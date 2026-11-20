import { bytesToHex, decodeFunctionData, formatEther, parseEventLogs } from "viem";
import type { Hex, Log } from "viem";
import { alarmText, checkBatch, exitGovernorAbi, RollupState, signText } from "@exitgov/core";
import type { Address, BatchHeader, Verdict } from "@exitgov/core";
import { errorText, getLogs, publicClient, read, write } from "./chain.js";
import { diana, loadDeployment } from "./config.js";
import { addressParam, HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { txQueue } from "./native.js";
import { BoundKeys, depositAt, openBatch, senders } from "./rollup.js";

const REASON_INVARIANT = 1;
const REASON_DATA_UNAVAILABLE = 2;
const WINDOW_UQOR = 2_000_000n;
const PAY_CHECK_MS = 60_000;
// Keepers on several watchtowers would race for the same payout. Each starts this much later than
// the one before it in the deployment's watcher list, so the first payout lands before the next look.
const KEEPER_STAGGER_MS = 20_000;
// A relayed claim costs the watchtower about 0.03 QOR of gas. Smaller claims are better sent by
// their owner: claimExit is open to anyone.
const MIN_RELAYED_CLAIM = 10n ** 17n;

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
  const send = txQueue(me, WINDOW_UQOR, [d.rollup], log);

  /**
   * Pays queued exits from the budget: a nearly full bucket, or whatever empties the queue. Smaller
   * payouts only spend gas, and processQueue does not revert when there is nothing to pay.
   */
  const payQueue = async () => {
    if (BigInt(Math.floor(Date.now() / 1000)) < ((await read(d.rollup, "frozenUntil")) as bigint)) return;
    const worthIt = async () => {
      const [{ result }, [available, capacity]] = await Promise.all([
        publicClient.simulateContract({ address: d.rollup, abi: exitGovernorAbi, functionName: "processQueue", args: [16n], account: me.evm }),
        read(d.rollup, "budgetNow") as Promise<readonly [bigint, bigint, bigint]>,
      ]);
      return result > 0n && (result < available || available * 20n >= capacity * 19n);
    };
    if (!(await worthIt())) return;
    const r = await send(async () => ((await worthIt()) ? write(me, d.rollup, "processQueue", [16n]) : null));
    if (!r) return;
    const paid = parseEventLogs({ abi: exitGovernorAbi, logs: r.logs, eventName: "ExitPaid" }).reduce((sum, e) => sum + e.args.amount, 0n);
    log(`paid ${formatEther(paid)} QOR of queued exits: tx ${r.transactionHash}`);
  };

  serve(port, {
    "GET /proof": (_req, url) => {
      const a = addressParam(url.pathname.split("/")[2]);
      const b = BigInt(url.searchParams.get("batch") ?? next - 1n);
      const s = snapshots.get(b);
      if (!s) throw new HttpError(404, `no verified state for batch ${b}`);
      return { batch: b, root: s.root(), proof: s.proof(a), servedBy: me.evm };
    },
    "GET /status": () => ({ verified: next, root: state.root(), unreadable: [...unreadable.keys()] }),
    // Claims an account's exits against the newest final batch this watchtower verified, then pays
    // the queue. The payout always goes to the account, so relaying costs it nothing but gas.
    "POST /claim": async (_req, _url, body) => {
      const account = addressParam((body as { account?: string }).account);
      let b = next - 1n;
      while (b >= 0n && !(await read(d.rollup, "isFinal", [b]))) b--;
      if (b < 0n) throw new HttpError(409, "no batch this watchtower has verified is final yet");
      const proof = snapshots.get(b)!.proof(account);
      const exitTotal = BigInt(proof.exitTotal);
      const claimed = (await read(d.rollup, "claimedTotal", [account])) as bigint;
      if (exitTotal <= claimed) {
        throw new HttpError(409, `nothing to claim yet: by final batch ${b} this account had sent ${formatEther(exitTotal)} QOR to exit, and ${formatEther(claimed)} QOR is claimed`);
      }
      if (exitTotal - claimed < MIN_RELAYED_CLAIM) {
        throw new HttpError(409, `this watchtower relays claims of ${formatEther(MIN_RELAYED_CLAIM)} QOR or more; call claimExit yourself for less`);
      }
      const args = [account, b, BigInt(proof.balance), BigInt(proof.nonce), exitTotal, proof.siblings] as const;
      const r = await send(() => write(me, d.rollup, "claimExit", args)).catch((e: unknown) => {
        throw new HttpError(502, `the claim was not sent: ${errorText(e)}`);
      });
      log(`claimed ${formatEther(exitTotal - claimed)} QOR for ${account} against batch ${b}: tx ${r.transactionHash}`);
      payQueue().catch((e: unknown) => log(`paying the queue failed: ${errorText(e)}`));
      return { batch: b, amount: exitTotal - claimed, tx: r.transactionHash };
    },
  });

  const alarm = async (b: bigint, reason: number, why: string) => {
    const key = `${b}:${reason}`;
    if (alarmed.has(key)) return;
    alarmed.add(key);
    const r = await send(async () => {
      const seq = (await read(d.rollup, "alarmSeq", [me.evm])) as bigint;
      const sig = signText(me.pq, diana.chainId, alarmText(d.rollup, me.evm, b, reason, seq));
      return write(me, d.rollup, "raiseAlarm", [me.evm, b, reason, seq, bytesToHex(me.pq.publicKey), sig]);
    });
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
    const r = await send(() => challenge(me, d.rollup, b, v));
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
      const logs = await getLogs(d.rollup, fromBlock, head);
      const events = parseEventLogs({ abi: exitGovernorAbi, logs }) as unknown as (Log & { eventName: string; args: Record<string, unknown> })[];
      for (const ev of events) await onLog(ev);
      fromBlock = head + 1n;
    } catch (e) {
      log(`tick failed: ${errorText(e)}`);
    } finally {
      busy = false;
    }
  };
  log(`watching ${d.rollup} from block ${fromBlock}, serving proofs on :${port}`);
  setInterval(tick, intervalMs);
  const keeper = () => payQueue().catch((e: unknown) => log(`paying the queue failed: ${errorText(e)}`));
  setTimeout(() => setInterval(keeper, PAY_CHECK_MS), Math.max(0, d.watchers.map((w) => w.toLowerCase()).indexOf(me.evm)) * KEEPER_STAGGER_MS);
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
