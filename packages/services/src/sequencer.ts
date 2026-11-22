import { randomBytes } from "node:crypto";
import { bytesToHex, encodeFunctionData, hexToBytes, parseEventLogs } from "viem";
import type { Hex } from "viem";
import {
  batchText,
  draftBatch,
  exitGovernorAbi,
  exitText,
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
  signText,
  takeoverText,
  txHash,
  userBody,
  ZERO32,
} from "@exitgov/core";
import type { Address, InboxEntry, UserKind, UserTx } from "@exitgov/core";
import { errorText, getLogs, publicClient, read, readOps, write, writeCourt, writeOps } from "./chain.js";
import { diana, loadDeployment, operatorApis, operators, windowTargets } from "./config.js";
import type { Deployment } from "./config.js";
import { addressParam, HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { txQueue, WINDOW_UQOR } from "./native.js";
import { BoundKeys, inboxAt, inboxRange, Ledger, openDeposit, sealBatch, sealedOpenings } from "./rollup.js";
import { Sessions } from "./signin.js";

/** How long a promise gives the sequencer to include a transfer. */
const PROMISE_SECONDS = 120n;
/**
 * The testnet RPC sits behind a filter that refuses any request over 128 KiB, which a signed
 * transaction reaches at about 65,400 bytes of calldata. Every user transaction carries its
 * 4,627-byte ML-DSA-87 signature in the sealed data, so a batch stops here before maxTxsPerBatch (EVIDENCE row 92).
 */
const MAX_CALLDATA = 64_000;
/**
 * Signed transfers a batch carries within MAX_CALLDATA, as measured on diana: 7,972 bytes for the
 * header and the signer's key and signature, 1,632 for each ML-KEM recipient, and 5,184 for each
 * transfer, nearly all of it the sender's signature. Five recipients leave room for nine.
 */
const transfersPerBatch = (recipients: number) => Math.max(1, Math.floor((MAX_CALLDATA - 7_972 - 1_632 * recipients) / 5_184));
// Standbys act on the same chain state. Each waits this much longer than the one before it in the
// operator list, so the first one's takeover lands before the next one looks.
const STAGGER_MS = 20_000;

const KINDS: Record<string, UserKind> = {
  transfer: KIND_TRANSFER,
  exit: KIND_EXIT,
  policy: KIND_POLICY,
  freeze: KIND_FREEZE,
  unfreeze: KIND_UNFREEZE,
  cancel: KIND_CANCEL,
};

const blind = () => bytesToHex(randomBytes(32));
const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Promised {
  txHash: Hex;
  to: Address;
  amount: bigint;
  batch: bigint;
  by: bigint;
}

/**
 * The sequencer role, for any operator (SPEC section 17). While the operator is the active
 * sequencer it accepts transactions, promises transfers, and builds, seals, signs and submits
 * batches. Otherwise it stands by: it follows every batch, refuses transactions with the active
 * operator's address, probes the active operator's API, and takes over once the contract allows.
 * A watchtower passes its own transaction queue, so one account never sends two transactions at once.
 */
export async function runSequencer(name: string, port: number, intervalMs: number, sharedSend?: ReturnType<typeof txQueue>) {
  const d = loadDeployment();
  const me = await loadActor(name);
  const log = (msg: string) => console.log(`${new Date().toISOString()} ${name} sequencer ${msg}`);
  const keys = await BoundKeys.for(d.rollup);
  const sessions = new Sessions(d.rollup);
  const send = sharedSend ?? txQueue(me, WINDOW_UQOR, windowTargets(), log);
  const ops = d.operators!;
  const [maxTxs, takeoverDelay, courtAddress] = (await Promise.all([
    read(d.rollup, "maxTxsPerBatch"),
    readOps(ops, "takeoverDelay"),
    read(d.rollup, "promiseCourt"),
  ])) as [number, bigint, Address];
  /** The minimum bond grows with the escrow (SPEC section 17), so it is read each time. */
  const minBond = () => readOps(ops, "minBond") as Promise<bigint>;
  const court = courtAddress.toLowerCase() as Address;
  const kemKeys = d.kemKeys!.map((k) => hexToBytes(k));
  const order = operators(d);
  const apis = operatorApis(d);
  const ledger = new Ledger(d, me, name, keys);
  await ledger.sync();
  let pool: UserTx[] = [];
  const promised = new Map<Hex, Promised>();
  const openings = new Map<bigint, Hex>();
  let openingsScanned = BigInt(d.deployBlock) - 1n;
  let active: Address = ((await readOps(ops, "sequencer")) as Address).toLowerCase() as Address;
  let wasActive = same(active, me.evm);
  /** Since when the active operator's API has not answered, while we stand by. */
  let unreachableSince: number | null = null;
  log(`${d.rollup} at batch ${ledger.next}, state ${ledger.state.digest()}; ${wasActive ? "active" : `standing by for ${active}`}`);

  const pending = () => {
    const s = ledger.state.clone();
    for (const tx of pool) s.applyUser(tx, nowSeconds(), blind(), keys.rules());
    return s;
  };

  /** Promises whose transfers no submitted batch holds yet, which the bond must cover. */
  const exposure = () => [...promised.values()].reduce((sum, p) => sum + p.amount, 0n);

  serve(port, {
    "GET /health": async () => ({ operator: me.evm, active: same(active, me.evm), sequencer: active, batch: ledger.next }),
    "POST /tx": async (_req, _url, body) => {
      if (!same(active, me.evm)) throw new HttpError(409, `${me.evm} is not the active sequencer; ${active} is`);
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
      return { committed: ledger.state.get(a), pending: pending().get(a), batch: ledger.next - 1n };
    },
    "GET /proof": (req, url) => {
      const a = addressParam(url.pathname.split("/")[2]);
      sessions.require(req, a);
      const b = BigInt(url.searchParams.get("batch") ?? ledger.next - 1n);
      const s = ledger.snapshots.get(b);
      if (!s) throw new HttpError(404, `no state for batch ${b}`);
      return { batch: b, state: s.opening(), proof: s.proof(a) };
    },
  });
  log(`listening on :${port}`);

  /**
   * A signed promise to include the transfer by the batch after next and within two minutes, if
   * this operator's bond still covers everything it promised (SPEC section 14); null otherwise.
   */
  /**
   * The largest batch that fits both maxTxsPerBatch and MAX_CALLDATA: when the calldata is too
   * large, it drafts again with fewer transitions, in proportion, until it fits.
   */
  function fitBatch(args: { index: bigint; inboxStart: bigint; inbox: InboxEntry[]; salt: Hex; time: bigint }) {
    const pubkey = bytesToHex(me.pq.publicKey);
    let limit = maxTxs;
    for (;;) {
      const next = ledger.state.clone();
      const inbox = args.inbox.slice(0, limit);
      const draft = draftBatch(next, keys.rules(), { ...args, inbox, txs: pool, maxTxs: limit, blind });
      const sealed = sealBatch(d.rollup, args.index, kemKeys, args.salt, draft.plaintext);
      const header = finishHeader(draft, sealed);
      const signature = signText(me.pq, diana.chainId, batchText(d.rollup, header));
      const size = (encodeFunctionData({ abi: exitGovernorAbi, functionName: "submitBatch", args: [header, pubkey, signature, sealed] }).length - 2) / 2;
      if (size <= MAX_CALLDATA || draft.steps.length <= 1) return { next, draft, sealed, header, signature, size, fromInbox: inbox.length };
      limit = Math.min(draft.steps.length - 1, Math.floor((draft.steps.length * MAX_CALLDATA) / size));
    }
  }

  /**
   * A promise counts the transactions ahead of this one in the pool: each batch takes at most
   * transfersPerBatch of them, one batch per tick, and one more batch is allowed for a tick
   * already under way or deposits that take room first. A tick that sends a batch takes up to
   * twice the interval (11 to 19 s measured against 10 s), so each batch ahead adds two.
   */
  async function promise(tx: UserTx) {
    const bond = (await readOps(ops, "bondOf", [me.evm])) as bigint;
    if (exposure() + tx.amount > bond) return null;
    const ahead = BigInt(Math.floor((pool.length - 1) / Math.min(maxTxs, transfersPerBatch(kemKeys.length))));
    const p: Promised = {
      txHash: txHash(d.rollup, tx, userBody(tx)),
      to: tx.to,
      amount: tx.amount,
      batch: ledger.next + 1n + ahead,
      by: nowSeconds() + PROMISE_SECONDS + (2n * ahead * BigInt(intervalMs)) / 1000n,
    };
    promised.set(p.txHash, p);
    const text = promiseText(d.rollup, me.evm, p.txHash, p.to, p.amount, p.batch, p.by);
    return { ...p, sequencer: me.evm, text, signature: signText(me.pq, diana.chainId, text), pubkey: bytesToHex(me.pq.publicKey) };
  }

  /**
   * The deposits' openings, decrypted with this operator's own ML-KEM key; null while a deposit's
   * log has not been read yet. Only an opening that is there and does not open voids its deposit.
   */
  async function withOpenings(entries: InboxEntry[]): Promise<InboxEntry[] | null> {
    if (entries.some((e) => e.kind === 1 && !openings.has(e.index))) {
      const head = await publicClient.getBlockNumber({ cacheTime: 0 });
      for (const [k, v] of await sealedOpenings(d.rollup, openingsScanned + 1n, head)) openings.set(k, v);
      openingsScanned = head;
    }
    const unread = entries.find((e) => e.kind === 1 && !openings.has(e.index));
    if (unread) {
      log(`waiting for the log of deposit ${unread.index}`);
      return null;
    }
    return entries.map((e) => {
      if (e.kind !== 1) return e;
      const opening = openDeposit(me, d.rollup, openings.get(e.index)!, e.data);
      if (!opening) log(`deposit ${e.index} cannot be opened: it will be refunded to ${e.account}`);
      return { ...e, opening };
    });
  }

  async function reachable(operator: Address): Promise<boolean> {
    const url = apis.get(operator);
    if (!url) return false;
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Standing by: take over once the active operator is silent or unbonded; and if its API stops
   * answering while nothing waits in the inbox, start the silence clock with a probe.
   */
  async function standBy() {
    const [myBond, min] = (await Promise.all([readOps(ops, "bondOf", [me.evm]), minBond()])) as [bigint, bigint];
    if (myBond < min) return;
    const [activeBond, head, length, eraStart, block] = (await Promise.all([
      readOps(ops, "bondOf", [active]),
      read(d.rollup, "headInboxEnd"),
      read(d.rollup, "inboxLength"),
      readOps(ops, "eraStart"),
      publicClient.getBlock(),
    ])) as [bigint, bigint, bigint, bigint, { timestamp: bigint }];
    let due = activeBond < min;
    if (!due && head < length) {
      const waiting = await inboxAt(d.rollup, head);
      due = block.timestamp >= (waiting.time > eraStart ? waiting.time : eraStart) + takeoverDelay;
    }
    const rank = order.filter((o) => !same(o, active)).indexOf(me.evm);
    if (due) {
      await sleep(rank * STAGGER_MS);
      if (!same((await readOps(ops, "sequencer")) as Address, active)) return;
      const era = (await readOps(ops, "era")) as bigint;
      const signature = signText(me.pq, diana.chainId, takeoverText(d.rollup, me.evm, era));
      const r = await send(() => writeOps(me, ops, "takeOver", [me.evm, bytesToHex(me.pq.publicKey), signature]));
      log(`took over from ${active} (${activeBond < min ? "unbonded" : "silent"}) in era ${era + 1n}: block ${r.blockNumber}, tx ${r.transactionHash}`);
      return;
    }
    if (head < length || (await reachable(active))) {
      unreachableSince = null;
      return;
    }
    unreachableSince ??= Date.now();
    if (Date.now() - unreachableSince < (Number(takeoverDelay) * 1000) / 4) return;
    await sleep(rank * STAGGER_MS);
    if (((await read(d.rollup, "inboxLength")) as bigint) > ((await read(d.rollup, "headInboxEnd")) as bigint)) return;
    const signature = signText(me.pq, diana.chainId, exitText(d.rollup, me.evm, me.evm, 0n, 0n));
    const r = await send(() => write(me, d.rollup, "forceTx", [KIND_EXIT, me.evm, me.evm, 0n, 0n, ZERO32, bytesToHex(me.pq.publicKey), signature]));
    log(`${active} has not answered for ${Math.round((Date.now() - unreachableSince) / 1000)} s: probed it with a forced no-op, tx ${r.transactionHash}`);
    unreachableSince = null;
  }

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if ((await read(d.rollup, "hatchOpen")) as boolean) return;
      active = ((await readOps(ops, "sequencer")) as Address).toLowerCase() as Address;
      const dropped = await ledger.sync();
      if (dropped > 0n) {
        log(`a challenge dropped ${dropped} batches; back at batch ${ledger.next}`);
        pool = [];
      }
      await answerClaims(d, me, court, send, ledger, log);
      if (!same(active, me.evm)) {
        if (wasActive) {
          log(`replaced as sequencer by ${active}; dropping ${pool.length} unbatched transactions, which their signers must send again`);
          pool = [];
          promised.clear();
          wasActive = false;
        }
        return await standBy();
      }
      if (!wasActive) {
        log(`active sequencer from batch ${ledger.next}`);
        wasActive = true;
      }
      // A watcher that could not read a batch demands its data: reveal it, or the batch and the bond are lost.
      for (let b = (await read(d.rollup, "blockedFrom")) as bigint; b < ledger.next; b = (await read(d.rollup, "blockedFrom")) as bigint) {
        const saved = ledger.saved(b);
        if (!saved) {
          log(`batch ${b}'s data is demanded, but this operator has no copy`);
          break;
        }
        const r = await send(() => write(me, d.rollup, "revealPlaintext", [b, saved.salt, saved.plaintext]));
        log(`revealed batch ${b} on demand: block ${r.blockNumber}, tx ${r.transactionHash}`);
      }
      // The inbox goes first, as much as fits. Leaving an entry waiting past inclusionDelay
      // would make the contract refuse the batch.
      const inboxStart = (await read(d.rollup, "headInboxEnd")) as bigint;
      const inboxLength = (await read(d.rollup, "inboxLength")) as bigint;
      const take = inboxLength - inboxStart > BigInt(maxTxs) ? BigInt(maxTxs) : inboxLength - inboxStart;
      const inbox = await withOpenings(await inboxRange(d.rollup, inboxStart, inboxStart + take));
      if (inbox === null || (inbox.length === 0 && pool.length === 0)) return;
      const [bond, min] = (await Promise.all([readOps(ops, "bondOf", [me.evm]), minBond()])) as [bigint, bigint];
      if (bond < min) return log(`cannot submit: the bond, ${bond} wei, is below the minimum of ${min} wei, which grows with the escrow; top it up with postBond`);

      // The batch's clock: the newest block's time, never before the last batch's.
      const index = ledger.next;
      const block = await publicClient.getBlock();
      const headTime = index === 0n ? 0n : ledger.saved(index - 1n)!.header.time;
      const time = block.timestamp > headTime ? block.timestamp : headTime;
      const salt = bytesToHex(randomBytes(32));
      const { next, draft, sealed, header, signature, size, fromInbox } = fitBatch({ index, inboxStart, inbox, salt, time });
      for (const r of draft.rejected) log(`dropped tx from ${r.tx.from}: ${r.reason}`);

      const receipt = await send(() => write(me, d.rollup, "submitBatch", [header, bytesToHex(me.pq.publicKey), signature, sealed]));
      ledger.append({ header, salt, plaintext: draft.plaintext }, next);
      const included = new Set(draft.steps.map((s) => s.tx));
      pool = pool.filter((tx) => !included.has(tx) && !draft.rejected.some((r) => r.tx === tx));
      // A promise whose transfer is in a submitted batch no longer counts against the bond.
      for (const s of draft.steps) promised.delete(s.txHash);
      log(`batch ${index}: ${draft.steps.length} transitions (${fromInbox} from the inbox), ${size} bytes of calldata, time ${time}, supply ${header.supply}, exited ${header.exited}, block ${receipt.blockNumber}, tx ${receipt.transactionHash}`);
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
 * Answers every open claim on a promise that a live batch kept, whoever signed the promise, so
 * that only broken promises are ever paid.
 */
async function answerClaims(d: Deployment, me: Actor, court: Address, send: ReturnType<typeof txQueue>, ledger: Ledger, log: (msg: string) => void) {
  const head = await publicClient.getBlockNumber();
  const from = claimsScanned === 0n ? BigInt(d.deployBlock) : claimsScanned + 1n;
  if (from > head) return;
  const logs = await getLogs(court, from, head);
  claimsScanned = head;
  for (const ev of parseEventLogs({ abi: promiseCourtAbi, logs, eventName: "PromiseClaimed" })) {
    const { id, txHash: wanted, batchIndex } = ev.args;
    for (let b = 0n; b <= batchIndex && b < ledger.next; b++) {
      const saved = ledger.saved(b);
      const o = saved && openingsOf(d.rollup, saved.header, saved.plaintext)?.find((x) => x.txHash === wanted);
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
