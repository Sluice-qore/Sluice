import { bytesToHex, decodeFunctionData, parseEventLogs } from "viem";
import type { Hex, Log } from "viem";
import { alarmText, checkBatch, RollupState, signText } from "@exitgov/core";
import type { Address, BatchHeader, Verdict } from "@exitgov/core";
import { exitGovernorAbi } from "./artifact.js";
import { publicClient, read, write } from "./chain.js";
import { diana, loadDeployment } from "./config.js";
import { HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { openWindow, windowLive } from "./native.js";
import { BoundKeys, depositAt, openBatch, senders } from "./rollup.js";

const REASON_INVARIANT = 1;
const REASON_DATA_UNAVAILABLE = 2;

export async function runWatchtower(name: string, port: number, intervalMs: number) {
  const d = loadDeployment();
  const me = await loadActor(name);
  const keys = new BoundKeys(d.rollup);
  const log = (msg: string) => console.log(`${new Date().toISOString()} ${name} ${msg}`);

  let state = new RollupState(d.rollup);
  const snapshots = new Map<bigint, RollupState>();
  let next = 0n; // the next batch index to verify
  const unreadable = new Map<bigint, { header: BatchHeader; block: bigint }>();
  const alarmed = new Set<string>();
  let fromBlock = BigInt(d.deployBlock);

  serve(port, {
    "GET /proof": (_req, url) => {
      const a = url.pathname.split("/")[2]?.toLowerCase() as Address;
      const b = BigInt(url.searchParams.get("batch") ?? next - 1n);
      const s = snapshots.get(b);
      if (!s) throw new HttpError(404, `no verified state for batch ${b}`);
      return { batch: b, root: s.root(), proof: s.proof(a), servedBy: me.evm };
    },
    "GET /status": () => ({ verified: next, root: state.root(), unreadable: [...unreadable.keys()] }),
  });

  if (!(await windowLive(me))) log(`EVM window opened: ${await openWindow(me, 1_000_000n)}`);

  const alarm = async (b: bigint, reason: number, why: string) => {
    const key = `${b}:${reason}`;
    if (alarmed.has(key)) return;
    alarmed.add(key);
    const seq = (await read(d.rollup, "alarmSeq", [me.evm])) as bigint;
    const sig = signText(me.pq, diana.chainId, alarmText(d.rollup, me.evm, b, reason, seq));
    const r = await write(me, d.rollup, "raiseAlarm", [me.evm, b, reason, seq, bytesToHex(me.pq.publicKey), sig]);
    log(`ALARM reason ${reason} on batch ${b} (${why}): block ${r.blockNumber}, tx ${r.transactionHash}`);
  };

  const stillLive = async (h: BatchHeader) => {
    if (h.index >= ((await read(d.rollup, "batchCount")) as bigint)) return false;
    const onChain = (await read(d.rollup, "getBatch", [h.index])) as { dataHash: Hex };
    return onChain.dataHash === h.dataHash;
  };

  const verify = async (header: BatchHeader, salt: Hex, plaintext: Hex, block: bigint) => {
    const b = header.index;
    const deposits = new Map<bigint, { to: Address; amount: bigint }>();
    for (let i = header.depositsStart; i < header.depositsEnd; i++) deposits.set(i, await depositAt(d.rollup, i));
    await keys.load(senders(plaintext));
    const v = checkBatch({ state, rules: keys.rules(), header, salt, plaintext, deposit: (i) => deposits.get(i) });
    if (v.kind === "ok") {
      state = v.next;
      snapshots.set(b, state.clone());
      next = b + 1n;
      log(`batch ${b} verified: ${header.txCount} transitions, root ${state.root()}`);
      return;
    }
    // When catching up on history, the batch may already be gone; its BatchRejected event follows.
    if (!(await stillLive(header))) return log(`batch ${b} is no longer live; waiting for its rejection`);
    if (v.kind === "unavailable") return alarm(b, REASON_DATA_UNAVAILABLE, v.reason);
    log(`batch ${b} is wrong: ${v.reason}`);
    if (await read(d.rollup, "isFinal", [b])) return alarm(b, REASON_INVARIANT, `final batch is wrong: ${v.reason}`);
    const r = await challenge(me, d.rollup, b, v);
    const [submitted, caught] = await Promise.all([publicClient.getBlock({ blockNumber: block }), publicClient.getBlock({ blockNumber: r.blockNumber })]);
    log(`challenged batch ${b}: block ${r.blockNumber}, ${r.blockNumber - block} blocks and ${caught.timestamp - submitted.timestamp} s after it landed, tx ${r.transactionHash}`);
  };

  const onLog = async (ev: Log & { eventName: string; args: Record<string, unknown> }) => {
    const a = ev.args;
    if (ev.eventName === "BatchRejected") {
      const b = a.index as bigint;
      log(`batch ${b} rejected (reason ${a.reason}); rolling back`);
      state = b === 0n ? new RollupState(d.rollup) : snapshots.get(b - 1n)!.clone();
      for (const k of [...snapshots.keys()]) if (k >= b) snapshots.delete(k);
      for (const k of [...unreadable.keys()]) if (k >= b) unreadable.delete(k);
      next = b;
      return;
    }
    if (ev.eventName === "BatchSubmitted") {
      const b = a.index as bigint;
      if (b !== next || unreadable.size > 0) return;
      const tx = await publicClient.getTransaction({ hash: ev.transactionHash! });
      const call = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input });
      const [h, , , sealed] = call.args as readonly [BatchHeader, Hex, Hex, Hex];
      const header = { ...h, txCount: Number(h.txCount) };
      const opened = openBatch(me, d.rollup, b, sealed);
      if (!opened) {
        unreadable.set(b, { header, block: ev.blockNumber! });
        return alarm(b, REASON_DATA_UNAVAILABLE, "cannot open the sealed data");
      }
      return verify(header, opened.salt, opened.plaintext, ev.blockNumber!);
    }
    if (ev.eventName === "PlaintextRevealed") {
      const b = a.index as bigint;
      const pending = unreadable.get(b);
      if (!pending) return;
      const tx = await publicClient.getTransaction({ hash: ev.transactionHash! });
      const [, salt, plaintext] = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input }).args as readonly [bigint, Hex, Hex];
      unreadable.delete(b);
      return verify(pending.header, salt, plaintext, pending.block);
    }
    if (ev.eventName === "ExitQueued") {
      const account = a.account as Address;
      const s = snapshots.get(a.batchIndex as bigint);
      if (!s) return;
      const claimed = (await read(d.rollup, "claimedTotal", [account])) as bigint;
      const ours = s.get(account).exitTotal;
      if (claimed > ours) await alarm(a.batchIndex as bigint, REASON_INVARIANT, `claim ${a.claimId} takes ${account} to ${claimed}, but its exit total is ${ours}`);
    }
  };

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const head = await publicClient.getBlockNumber();
      if (head < fromBlock) return;
      const logs = await publicClient.getLogs({ address: d.rollup, fromBlock, toBlock: head });
      const events = parseEventLogs({ abi: exitGovernorAbi, logs }) as unknown as (Log & { eventName: string; args: Record<string, unknown> })[];
      for (const ev of events) await onLog(ev);
      fromBlock = head + 1n;
    } catch (e) {
      log(`tick failed: ${(e as Error).message.split("\n")[0]}`);
    } finally {
      busy = false;
    }
  };
  log(`watching ${d.rollup} from block ${fromBlock}, serving proofs on :${port}`);
  setInterval(tick, intervalMs);
  await tick();
}

/** Sends the contract call that matches a verdict. */
export async function challenge(actor: Actor, rollup: Address, b: bigint, v: Verdict) {
  switch (v.kind) {
    case "challengeTransition":
      return write(actor, rollup, "challengeTransition", [b, v.opening, v.body, v.first, v.second, v.pubkey]);
    case "challengeLink":
      return write(actor, rollup, "challengeLink", [b, v.link, v.x, v.y]);
    case "challengeData":
      return write(actor, rollup, "challengeData", [b, v.salt, v.plaintext]);
    default:
      throw new Error(`nothing to challenge: ${v.kind}`);
  }
}
