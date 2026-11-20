import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { bytesToHex } from "viem";
import type { Hex } from "viem";
import {
  batchText,
  draftBatch,
  finishHeader,
  InvalidTx,
  KIND_EXIT,
  KIND_TRANSFER,
  RollupState,
  signText,
} from "@exitgov/core";
import type { UserTx } from "@exitgov/core";
import { errorText, read, write } from "./chain.js";
import { diana, loadDeployment, windowTargets } from "./config.js";
import { addressParam, HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import { txQueue } from "./native.js";
import { BoundKeys, inboxRange, parse, rebuildFromSaved, registryKemKey, savedBatchFile, sealBatch, stringify } from "./rollup.js";
import { Sessions } from "./signin.js";

const QOR = 1_000_000n;

const log = (msg: string) => console.log(`${new Date().toISOString()} sequencer ${msg}`);

export async function runSequencer(port: number, intervalMs: number) {
  const d = loadDeployment();
  const me = await loadActor("sequencer");
  const keys = await BoundKeys.for(d.rollup);
  const sessions = new Sessions(d.rollup);
  const send = txQueue(me, 20n * QOR, windowTargets(), log);
  const maxTxs = Number(await read(d.rollup, "maxTxsPerBatch"));
  mkdirSync(dirname(savedBatchFile(0n)), { recursive: true });
  const kemKeys = await Promise.all([...d.watchers, d.auditor].map(registryKemKey));
  let { state, snapshots } = await rebuildFromSaved(d, keys);
  let pool: UserTx[] = [];
  log(`${d.rollup} at batch ${snapshots.size}, state ${state.digest()}`);

  const pending = () => {
    const s = state.clone();
    for (const tx of pool) s.applyUser(tx, keys.rules());
    return s;
  };

  serve(port, {
    "POST /tx": async (_req, _url, body) => {
      const tx = parseTx(body);
      await keys.load([tx.from]);
      if (!keys.rules().boundKey(tx.from)) throw new HttpError(400, "the sender's key is not bound in the contract: deposit first, or call bindKey");
      try {
        pending().applyUser(tx, keys.rules());
      } catch (e) {
        if (e instanceof InvalidTx) throw new HttpError(400, e.message);
        throw e;
      }
      pool.push(tx);
      log(`accepted ${tx.kind === KIND_TRANSFER ? "transfer" : "exit"} from ${tx.from} nonce ${tx.nonce}`);
      return { accepted: true, position: pool.length };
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
      const inbox = await inboxRange(d.rollup, inboxStart, inboxStart + take);
      if (inbox.length === 0 && pool.length === 0) return;

      const salt = bytesToHex(randomBytes(32));
      const next = state.clone();
      const draft = draftBatch(next, keys.rules(), { index: chainCount, inboxStart, inbox, txs: pool, salt, maxTxs });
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
      log(`batch ${chainCount}: ${draft.steps.length} transitions (${inbox.length} from the inbox), supply ${header.supply}, exited ${header.exited}, block ${receipt.blockNumber}, tx ${receipt.transactionHash}`);
    } catch (e) {
      log(`tick failed: ${errorText(e)}`);
    } finally {
      busy = false;
    }
  };
  setInterval(tick, intervalMs);
  await tick();
}

function integer(v: string | undefined, name: string): bigint {
  if (!v || !/^\d{1,78}$/.test(v)) throw new HttpError(400, `${name} must be a decimal integer`);
  return BigInt(v);
}

function parseTx(body: unknown): UserTx {
  const b = body as Record<string, string>;
  const kind = b.kind === "transfer" ? KIND_TRANSFER : b.kind === "exit" ? KIND_EXIT : 0;
  if (!kind) throw new HttpError(400, "kind must be transfer or exit");
  if (!/^0x[0-9a-fA-F]{9254}$/.test(b.signature ?? "")) throw new HttpError(400, "signature must be 4,627 bytes of hex");
  return {
    kind,
    from: addressParam(b.from),
    to: addressParam(b.to),
    amount: integer(b.amount, "amount"),
    nonce: integer(b.nonce, "nonce"),
    signature: b.signature as Hex,
  };
}
