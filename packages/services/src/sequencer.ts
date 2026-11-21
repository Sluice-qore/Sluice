import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { bytesToHex, parseEventLogs } from "viem";
import type { Hex } from "viem";
import {
  batchText,
  draftBatch,
  finishHeader,
  InvalidTx,
  KIND_CANCEL,
  KIND_EXIT,
  KIND_FREEZE,
  KIND_POLICY,
  KIND_TRANSFER,
  KIND_UNFREEZE,
  openingsOf,
  promiseCourtAbi,
  promiseText,
  RollupState,
  signText,
  txHash,
  userBody,
  ZERO32,
} from "@exitgov/core";
import type { Address, BatchHeader, InboxEntry, UserKind, UserTx } from "@exitgov/core";
import { errorText, getLogs, publicClient, read, write, writeCourt } from "./chain.js";
import { diana, loadDeployment, windowTargets } from "./config.js";
import type { Deployment } from "./config.js";
import { addressParam, HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { txQueue } from "./native.js";
import {
  BoundKeys,
  inboxRange,
  openDeposit,
  parse,
  rebuildFromSaved,
  registryKemKey,
  savedBatchFile,
  sealBatch,
  sealedOpenings,
  stringify,
} from "./rollup.js";
import { Sessions } from "./signin.js";

const QOR = 1_000_000n;
/** How long a promise gives the sequencer to include a transfer. */
const PROMISE_SECONDS = 120n;

const KINDS: Record<string, UserKind> = {
  transfer: KIND_TRANSFER,
  exit: KIND_EXIT,
  policy: KIND_POLICY,
  freeze: KIND_FREEZE,
  unfreeze: KIND_UNFREEZE,
  cancel: KIND_CANCEL,
};

const log = (msg: string) => console.log(`${new Date().toISOString()} sequencer ${msg}`);
const blind = () => bytesToHex(randomBytes(32));
const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));

interface Promised {
  txHash: Hex;
  to: Address;
  amount: bigint;
  batch: bigint;
  by: bigint;
}

export async function runSequencer(port: number, intervalMs: number) {
  const d = loadDeployment();
  const me = await loadActor("sequencer");
  const keys = await BoundKeys.for(d.rollup);
  const sessions = new Sessions(d.rollup);
  const send = txQueue(me, 20n * QOR, windowTargets(), log);
  const maxTxs = Number(await read(d.rollup, "maxTxsPerBatch"));
  const court = ((await read(d.rollup, "promiseCourt")) as Address).toLowerCase() as Address;
  mkdirSync(dirname(savedBatchFile(0n)), { recursive: true });
  const kemKeys = await Promise.all([...d.watchers, d.auditor].map(registryKemKey));
  let { state, snapshots } = await rebuildFromSaved(d, keys);
  let pool: UserTx[] = [];
  const promised = new Map<Hex, Promised>();
  const openings = new Map<bigint, Hex>();
  let openingsScanned = BigInt(d.deployBlock) - 1n;
  log(`${d.rollup} at batch ${snapshots.size}, state ${state.digest()}`);

  const pending = () => {
    const s = state.clone();
    for (const tx of pool) s.applyUser(tx, nowSeconds(), blind(), keys.rules());
    return s;
  };

  /** Promises whose transfers no submitted batch holds yet, which the bond must cover. */
  const exposure = () => [...promised.values()].reduce((sum, p) => sum + p.amount, 0n);

  serve(port, {
    "POST /tx": async (_req, _url, body) => {
      const tx = parseTx(body);
      await keys.load([tx.from]);
      if (!keys.rules().boundKey(tx.from)) throw new HttpError(400, "the signer's key is not bound in the contract: call bindKey first");
      try {
        pending().applyUser(tx, nowSeconds(), blind(), keys.rules());
      } catch (e) {
        if (e instanceof InvalidTx) throw new HttpError(400, e.message);
        throw e;
      }
      pool.push(tx);
      log(`accepted ${Object.keys(KINDS).find((k) => KINDS[k] === tx.kind)} from ${tx.from} nonce ${tx.nonce}`);
      return { accepted: true, position: pool.length, promise: tx.kind === KIND_TRANSFER ? await promise(tx) : null };
    },
    "POST /bind": async (_req, _url, body) => {
      const account = addressParam((body as { account?: string }).account);
      if (BigInt((await read(d.rollup, "keyHash", [account])) as Hex) !== 0n) return { bound: true, already: true };
      try {
        const r = await send(() => write(me, d.rollup, "bindKey", [account]));
        log(`bound the key of ${account}: ${r.transactionHash}`);
        return { bound: true, tx: r.transactionHash };
      } catch (e) {
        throw new HttpError(400, `the contract refused to bind ${account}: register an ML-DSA-87 key with a proof of possession first (${errorText(e)})`);
      }
    },
    "POST /session": (_req, _url, body) => sessions.open(body),
    "GET /account": (req, url) => {
      const a = addressParam(url.pathname.split("/")[2]);
      sessions.require(req, a);
      return { committed: state.get(a), pending: pending().get(a), batch: snapshots.size - 1 };
    },
    "GET /proof": (req, url) => {
      const a = addressParam(url.pathname.split("/")[2]);
      sessions.require(req, a);
      const b = BigInt(url.searchParams.get("batch") ?? snapshots.size - 1);
      const s = snapshots.get(b);
      if (!s) throw new HttpError(404, `no state for batch ${b}`);
      return { batch: b, state: s.opening(), proof: s.proof(a) };
    },
  });
  log(`listening on :${port}`);

  /**
   * A signed promise to include the transfer by the batch after next and within two minutes, if
   * the bond still covers everything promised (SPEC section 14); null otherwise.
   */
  async function promise(tx: UserTx) {
    const bond = (await read(d.rollup, "bond")) as bigint;
    if (exposure() + tx.amount > bond) return null;
    const p: Promised = {
      txHash: txHash(d.rollup, tx, userBody(tx)),
      to: tx.to,
      amount: tx.amount,
      batch: BigInt(snapshots.size) + 1n,
      by: nowSeconds() + PROMISE_SECONDS,
    };
    promised.set(p.txHash, p);
    const text = promiseText(d.rollup, p.txHash, p.to, p.amount, p.batch, p.by);
    return { ...p, text, signature: signText(me.pq, diana.chainId, text), pubkey: bytesToHex(me.pq.publicKey) };
  }

  /** The deposits' openings, decrypted with the sequencer's own ML-KEM key. */
  async function withOpenings(entries: InboxEntry[]): Promise<InboxEntry[]> {
    const head = await publicClient.getBlockNumber();
    if (entries.some((e) => e.kind === 1 && !openings.has(e.index)) && head > openingsScanned) {
      for (const [k, v] of await sealedOpenings(d.rollup, openingsScanned + 1n)) openings.set(k, v);
      openingsScanned = head;
    }
    return entries.map((e) => {
      if (e.kind !== 1) return e;
      const sealed = openings.get(e.index);
      const opening = sealed ? openDeposit(me, d.rollup, sealed, e.data) : undefined;
      if (!opening) log(`deposit ${e.index} cannot be opened: it will be refunded to ${e.account}`);
      return { ...e, opening };
    });
  }

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if ((await read(d.rollup, "hatchOpen")) as boolean) return;
      const chainCount = (await read(d.rollup, "batchCount")) as bigint;
      if (chainCount < BigInt(snapshots.size)) {
        // A challenge rejected our batches: roll back and requeue their transactions.
        log(`rollback to batch ${chainCount}`);
        state = chainCount === 0n ? new RollupState(d.rollup) : snapshots.get(chainCount - 1n)!.clone();
        for (let i = chainCount; snapshots.has(i); i++) snapshots.delete(i);
        pool = [];
      }
      await answerClaims(d, me, court, send);
      // A watcher that could not read a batch demands its data: reveal it, or the batch and the bond are lost.
      for (let b = (await read(d.rollup, "blockedFrom")) as bigint; b < chainCount; b = (await read(d.rollup, "blockedFrom")) as bigint) {
        if (!existsSync(savedBatchFile(b))) {
          log(`batch ${b}'s data is demanded, but this sequencer did not write it`);
          break;
        }
        const saved = parse(readFileSync(savedBatchFile(b), "utf8")) as { salt: Hex; plaintext: Hex };
        const r = await send(() => write(me, d.rollup, "revealPlaintext", [b, saved.salt, saved.plaintext]));
        log(`revealed batch ${b} on demand: block ${r.blockNumber}, tx ${r.transactionHash}`);
      }
      // The inbox goes first, as much as fits. Leaving an entry waiting past inclusionDelay
      // would make the contract refuse the batch.
      const inboxStart = (await read(d.rollup, "headInboxEnd")) as bigint;
      const inboxLength = (await read(d.rollup, "inboxLength")) as bigint;
      const take = inboxLength - inboxStart > BigInt(maxTxs) ? BigInt(maxTxs) : inboxLength - inboxStart;
      const inbox = await withOpenings(await inboxRange(d.rollup, inboxStart, inboxStart + take));
      if (inbox.length === 0 && pool.length === 0) return;

      // The batch's clock: the newest block's time, never before the last batch's.
      const [block, headTime] = await Promise.all([publicClient.getBlock(), read(d.rollup, "headTime") as Promise<bigint>]);
      const time = block.timestamp > headTime ? block.timestamp : headTime;
      const salt = bytesToHex(randomBytes(32));
      const next = state.clone();
      const draft = draftBatch(next, keys.rules(), { index: chainCount, inboxStart, inbox, txs: pool, salt, maxTxs, time, blind });
      for (const r of draft.rejected) log(`dropped tx from ${r.tx.from}: ${r.reason}`);
      const sealed = sealBatch(d.rollup, chainCount, kemKeys, salt, draft.plaintext);
      const header = finishHeader(draft, sealed);
      const signature = signText(me.pq, diana.chainId, batchText(d.rollup, header));

      const receipt = await send(() => write(me, d.rollup, "submitBatch", [header, bytesToHex(me.pq.publicKey), signature, sealed]));
      writeFileSync(savedBatchFile(chainCount), stringify({ header, salt, plaintext: draft.plaintext }));
      state = next;
      snapshots.set(chainCount, state.clone());
      const included = new Set(draft.steps.map((s) => s.tx));
      pool = pool.filter((tx) => !included.has(tx) && !draft.rejected.some((r) => r.tx === tx));
      // A promise whose transfer is in a submitted batch no longer counts against the bond.
      for (const s of draft.steps) promised.delete(s.txHash);
      log(`batch ${chainCount}: ${draft.steps.length} transitions (${inbox.length} from the inbox), time ${time}, supply ${header.supply}, exited ${header.exited}, block ${receipt.blockNumber}, tx ${receipt.transactionHash}`);
    } catch (e) {
      log(`tick failed: ${errorText(e)}`);
    } finally {
      busy = false;
    }
  };

  setInterval(tick, intervalMs);
  await tick();
}

let claimsScanned = 0n;

/**
 * Answers every open claim on a promise the sequencer kept, with the transfer's opening from its
 * saved batches, so that only broken promises are ever paid.
 */
async function answerClaims(d: Deployment, me: Actor, court: Address, send: ReturnType<typeof txQueue>) {
  const head = await publicClient.getBlockNumber();
  const from = claimsScanned === 0n ? BigInt(d.deployBlock) : claimsScanned + 1n;
  if (from > head) return;
  const logs = await getLogs(court, from, head);
  claimsScanned = head;
  for (const ev of parseEventLogs({ abi: promiseCourtAbi, logs, eventName: "PromiseClaimed" })) {
    const { id, txHash: wanted, batchIndex } = ev.args;
    for (let b = 0n; b <= batchIndex; b++) {
      if (!existsSync(savedBatchFile(b))) continue;
      const saved = parse(readFileSync(savedBatchFile(b), "utf8")) as { header: BatchHeader; plaintext: Hex };
      const o = openingsOf(d.rollup, saved.header, saved.plaintext)?.find((x) => x.txHash === wanted);
      if (!o) continue;
      try {
        const r = await send(() => writeCourt(me, court, "answerPromise", [id, b, o]));
        log(`answered the claim on promise ${id.slice(0, 10)}… with transition ${o.index} of batch ${b}: ${r.transactionHash}`);
      } catch (e) {
        log(`could not answer the claim on promise ${id.slice(0, 10)}…: ${errorText(e)}`);
      }
      break;
    }
  }
}

function integer(v: string | undefined, name: string): bigint {
  if (!v || !/^\d{1,78}$/.test(v)) throw new HttpError(400, `${name} must be a decimal integer`);
  return BigInt(v);
}

function parseTx(body: unknown): UserTx {
  const b = body as Record<string, string>;
  const kind = KINDS[b.kind ?? ""];
  if (!kind) throw new HttpError(400, `kind must be one of ${Object.keys(KINDS).join(", ")}`);
  if (!/^0x[0-9a-fA-F]{9254}$/.test(b.signature ?? "")) throw new HttpError(400, "signature must be 4,627 bytes of hex");
  const ref = b.ref ?? ZERO32;
  if (!/^0x[0-9a-fA-F]{64}$/.test(ref)) throw new HttpError(400, "ref must be 32 bytes of hex");
  return {
    kind,
    from: addressParam(b.from),
    to: addressParam(b.to),
    amount: integer(b.amount, "amount"),
    nonce: integer(b.nonce, "nonce"),
    ref: ref.toLowerCase() as Hex,
    signature: b.signature as Hex,
  };
}
