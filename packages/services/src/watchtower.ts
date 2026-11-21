import { bytesToHex, decodeFunctionData, formatEther, parseEventLogs } from "viem";
import type { Hex, Log } from "viem";
import {
  alarmText,
  attestText,
  checkBatch,
  decodePlaintext,
  exitGovernorAbi,
  isUserKind,
  KIND_CANCEL,
  KIND_EXIT,
  KIND_FREEZE,
  KIND_POLICY,
  KIND_TRANSFER,
  KIND_UNFREEZE,
  openingsOf,
  promiseCourtAbi,
  RollupState,
  signText,
  stateDigest,
  headerState,
} from "@exitgov/core";
import type { Address, BatchHeader, Opening, Verdict } from "@exitgov/core";
import { errorText, getLogs, publicClient, read, write, writeCourt } from "./chain.js";
import { diana, loadDeployment, windowTargets } from "./config.js";
import { addressParam, HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { txQueue, WINDOW_UQOR } from "./native.js";
import { BoundKeys, inboxAt, inboxRange, openBatch, registryKey, senders } from "./rollup.js";
import { runSequencer } from "./sequencer.js";
import { Sessions } from "./signin.js";

const REASON_INVARIANT = 1;
const REASON_DATA_UNAVAILABLE = 2;
const KEEPER_EVERY_MS = 60_000;
// Watchtowers act on the same events. Each waits this much longer than the one before it in the
// deployment's watcher list, so the first one's transaction lands before the next one looks.
const STAGGER_MS = 20_000;

const KINDS: Record<string, number> = {
  transfer: KIND_TRANSFER,
  exit: KIND_EXIT,
  policy: KIND_POLICY,
  freeze: KIND_FREEZE,
  unfreeze: KIND_UNFREEZE,
  cancel: KIND_CANCEL,
};

type Event = Log & { eventName: string; args: Record<string, unknown> };

interface Payout {
  batch: bigint;
  from: Address;
  opening: Opening;
}

/**
 * A watchtower. Given a sequencer port, it also runs this watcher's standby sequencer in the same
 * process, sharing its transaction queue (SPEC section 17).
 */
export async function runWatchtower(name: string, port: number, intervalMs: number, sequencerPort?: number) {
  const d = loadDeployment();
  const me = await loadActor(name);
  const keys = await BoundKeys.for(d.rollup);
  const sessions = new Sessions(d.rollup);
  const log = (msg: string) => console.log(`${new Date().toISOString()} ${name} ${msg}`);
  const send = txQueue(me, WINDOW_UQOR, windowTargets(), log);
  if (sequencerPort) runSequencer(name, sequencerPort, 10_000, send).catch((e: unknown) => log(`the standby sequencer stopped: ${errorText(e)}`));
  const myIndex = Math.max(0, d.watchers.map((w) => w.toLowerCase()).indexOf(me.evm));
  const stagger = (ms: number) => new Promise((r) => setTimeout(r, ms * myIndex));

  let state = new RollupState(d.rollup);
  const snapshots = new Map<bigint, RollupState>();
  let next = 0n; // the next batch index to verify
  const unreadable = new Map<bigint, { header: BatchHeader; signer: Address; block: bigint }>();
  const alarmed = new Set<string>();
  /** Batches whose data a watcher demanded, by their reveal deadline. */
  const demanded = new Map<bigint, bigint>();
  const payouts = new Map<string, Payout>();
  const claimedPayouts = new Map<string, Payout>();
  /** The batches this watchtower verified, to answer claims on promises they kept. */
  const verified = new Map<bigint, { header: BatchHeader; plaintext: Hex }>();
  const court = ((await read(d.rollup, "promiseCourt")) as Address).toLowerCase() as Address;
  let fromBlock = BigInt(d.deployBlock);

  serve(port, {
    "POST /session": (_req, _url, body) => sessions.open(body),
    "GET /status": () => ({ verified: next, state: state.digest(), unreadable: [...unreadable.keys()] }),
    "GET /proof": (req, url) => {
      const a = addressParam(url.pathname.split("/")[2]);
      sessions.require(req, a);
      const b = BigInt(url.searchParams.get("batch") ?? next - 1n);
      const s = snapshots.get(b);
      if (!s) throw new HttpError(404, `no verified state for batch ${b}`);
      return { batch: b, state: s.opening(), proof: s.proof(a), servedBy: me.evm };
    },
    "GET /account": async (req, url) => {
      const a = addressParam(url.pathname.split("/")[2]);
      sessions.require(req, a);
      const mine = [...payouts.values(), ...claimedPayouts.values()].filter((p) => p.from === a);
      const guarding = state
        .entries()
        .filter(([, x]) => x.policy.guardian.toLowerCase() === a || (x.policy.pending && x.policy.pendingGuardian.toLowerCase() === a))
        .map(([account, x]) => ({ account, frozen: x.policy.frozen, pending: x.policy.pending, pendingAt: x.policy.pendingAt }));
      return {
        batch: next - 1n,
        account: state.get(a),
        guarding,
        payouts: await Promise.all(
          mine.map(async (p) => ({
            batch: p.batch,
            index: p.opening.index,
            to: p.opening.payTo,
            amount: p.opening.payAmount,
            final: (await read(d.rollup, "isFinal", [p.batch])) as boolean,
          })),
        ),
      };
    },
    /**
     * A transfer's opening and signed fields, for a proof of payment. Asking takes the transfer's
     * hash, which only the payer, or a payee it was given to, can know.
     */
    "GET /payment": async (_req, url) => {
      const wanted = (url.pathname.split("/")[2] ?? "").toLowerCase();
      for (const [b, v] of verified) {
        const o = openingsOf(d.rollup, v.header, v.plaintext)?.find((x) => x.txHash === wanted);
        if (!o) continue;
        const e = decodePlaintext(v.plaintext)![o.index]!;
        if (e.kind !== KIND_TRANSFER) throw new HttpError(400, "that transaction is not a transfer");
        await keys.load([e.from]);
        // The payer's bound key; a verifier checks it against the contract's binding.
        const pubkey = bytesToHex(keys.rules().boundKey(e.from)!);
        return { batch: b, opening: o, body: { from: e.from, to: e.to, amount: e.amount, nonce: e.nonce, ref: e.ref, signature: e.signature, pubkey } };
      }
      throw new HttpError(404, "no such transfer in a batch this watchtower verified");
    },
    /** The opening of a payout this watchtower verified, for a payout receipt. */
    "GET /payout": (_req, url) => {
      const key = `${url.searchParams.get("batch")}:${url.searchParams.get("index")}`;
      const p = payouts.get(key) ?? claimedPayouts.get(key);
      if (!p) throw new HttpError(404, "no such payout in a batch this watchtower verified");
      return { batch: p.batch, opening: p.opening };
    },
    /**
     * Queues a signed transaction on chain, past a sequencer that ignores it: an exit, a transfer,
     * a policy change or a guardian's freeze. The contract checks the signature.
     */
    "POST /force": async (_req, _url, body) => {
      const b = body as Record<string, string>;
      const kind = KINDS[b.kind ?? ""];
      if (!kind || !isUserKind(kind)) throw new HttpError(400, `kind must be one of ${Object.keys(KINDS).join(", ")}`);
      const from = addressParam(b.from);
      const to = addressParam(b.to);
      const ref = (b.ref ?? `0x${"0".repeat(64)}`) as Hex;
      if (!/^\d{1,78}$/.test(b.amount ?? "") || !/^\d{1,20}$/.test(b.nonce ?? "")) throw new HttpError(400, "amount and nonce must be decimal integers");
      if (!/^0x[0-9a-fA-F]{64}$/.test(ref)) throw new HttpError(400, "ref must be 32 bytes of hex");
      if (!/^0x[0-9a-fA-F]{9254}$/.test(b.signature ?? "")) throw new HttpError(400, "signature must be 4,627 bytes of hex");
      const pubkey = await registryKey(from);
      if (!pubkey) throw new HttpError(400, "the signer has no ML-DSA-87 key registered");
      const r = await send(() =>
        write(me, d.rollup, "forceTx", [kind, from, to, BigInt(b.amount!), BigInt(b.nonce!), ref, bytesToHex(pubkey), b.signature as Hex]),
      ).catch((e: unknown) => {
        throw new HttpError(400, `the contract refused the forced transaction: ${errorText(e)}`);
      });
      const [ev] = parseEventLogs({ abi: exitGovernorAbi, logs: r.logs, eventName: "ForcedTxQueued" });
      log(`relayed a forced ${b.kind} for ${from}: inbox ${ev?.args.inboxIndex}, tx ${r.transactionHash}`);
      return { inboxIndex: ev?.args.inboxIndex, tx: r.transactionHash };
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

  /** Vouch for a verified batch, once, if it is the next one to be attested and another operator signed it. */
  const attest = async (h: BatchHeader, signer: Address) => {
    if (signer.toLowerCase() === me.evm) return;
    await stagger(STAGGER_MS / 2);
    if (((await read(d.rollup, "attestedCount")) as bigint) !== h.index || !(await stillLive(h))) return;
    const post = stateDigest(headerState(h));
    const sig = signText(me.pq, diana.chainId, attestText(d.rollup, me.evm, h.index, post, h.dataHash));
    const r = await send(() => write(me, d.rollup, "attest", [h.index, me.evm, bytesToHex(me.pq.publicKey), sig]));
    log(`attested batch ${h.index}: block ${r.blockNumber}, tx ${r.transactionHash}`);
  };

  const verify = async (header: BatchHeader, signer: Address, salt: Hex, plaintext: Hex, block: bigint) => {
    const b = header.index;
    const entries = await inboxRange(d.rollup, header.inboxStart, header.inboxEnd);
    await keys.load(senders(plaintext));
    const v: Verdict = checkBatch({ state, rules: keys.rules(), header, salt, plaintext, inbox: (i) => entries.find((e) => e.index === i) });
    if (v.kind === "ok") {
      state = v.next;
      snapshots.set(b, state.clone());
      verified.set(b, { header, plaintext });
      next = b + 1n;
      for (const p of v.payouts) payouts.set(`${b}:${p.opening.index}`, { batch: b, from: p.from, opening: p.opening });
      log(`batch ${b} verified: ${header.txCount} transitions, ${v.payouts.length} payouts, supply ${formatEther(header.supply)} QOR, exited ${formatEther(header.exited)} QOR`);
      attest(header, signer).catch((e: unknown) => log(`attesting batch ${b} failed: ${errorText(e)}`));
      return;
    }
    // When catching up on history, the batch may already be gone; its BatchRejected event follows.
    if (!(await stillLive(header))) return log(`batch ${b} is no longer live; waiting for its rejection`);
    if (v.kind === "unavailable") return alarm(b, REASON_DATA_UNAVAILABLE, v.reason);
    log(`batch ${b} is wrong: ${v.reason}`);
    if (await read(d.rollup, "isFinal", [b])) return alarm(b, REASON_INVARIANT, `final batch is wrong: ${v.reason}`);
    // Watchers after the first wait their turn, so two do not send the same proof and one revert.
    await stagger(STAGGER_MS / 2);
    if (!(await stillLive(header))) return log(`batch ${b} was rejected on another watcher's proof`);
    const r = await send(() => challenge(me, d.rollup, b, v));
    const [submitted, caught] = await Promise.all([publicClient.getBlock({ blockNumber: block }), publicClient.getBlock({ blockNumber: r.blockNumber })]);
    log(`challenged batch ${b}: block ${r.blockNumber}, ${r.blockNumber - block} blocks and ${caught.timestamp - submitted.timestamp} s after it landed, tx ${r.transactionHash}`);
  };

  const onLog = async (ev: Event) => {
    const a = ev.args;
    if (ev.eventName === "BatchRejected") {
      const b = a.index as bigint;
      log(`batch ${b} rejected (reason ${a.reason}); rolling back`);
      state = b === 0n ? new RollupState(d.rollup) : snapshots.get(b - 1n)!.clone();
      for (const k of [...snapshots.keys()]) if (k >= b) snapshots.delete(k);
      for (const k of [...unreadable.keys()]) if (k >= b) unreadable.delete(k);
      for (const k of [...verified.keys()]) if (k >= b) verified.delete(k);
      for (const [k, p] of payouts) if (p.batch >= b) payouts.delete(k);
      for (const k of [...demanded.keys()]) if (k >= b) demanded.delete(k);
      next = b;
      return;
    }
    if (ev.eventName === "RevealDemanded") {
      demanded.set(a.index as bigint, a.deadline as bigint);
      return;
    }
    if (ev.eventName === "BatchSubmitted") {
      const b = a.index as bigint;
      if (b !== next || unreadable.size > 0) return;
      const tx = await publicClient.getTransaction({ hash: ev.transactionHash! });
      const call = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input });
      if (call.functionName !== "submitBatch") return;
      const [h, , , sealed] = call.args;
      const header = { ...h, txCount: Number(h.txCount) };
      const signer = a.signer as Address;
      const opened = openBatch(me, d.rollup, b, sealed);
      if (!opened) {
        unreadable.set(b, { header, signer, block: ev.blockNumber! });
        return alarm(b, REASON_DATA_UNAVAILABLE, "cannot open the sealed data");
      }
      return verify(header, signer, opened.salt, opened.plaintext, ev.blockNumber!);
    }
    if (ev.eventName === "PlaintextRevealed") {
      const b = a.index as bigint;
      demanded.delete(b);
      const pending = unreadable.get(b);
      if (!pending) return;
      const tx = await publicClient.getTransaction({ hash: ev.transactionHash! });
      const [, salt, plaintext] = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input }).args as readonly [bigint, Hex, Hex];
      unreadable.delete(b);
      return verify(pending.header, pending.signer, salt, plaintext, pending.block);
    }
    if (ev.eventName === "ExitClaimed") {
      const key = `${a.batchIndex}:${a.position}`;
      const p = payouts.get(key);
      if (p) {
        claimedPayouts.set(key, p);
        payouts.delete(key);
      }
      return;
    }
    if (ev.eventName === "HatchOpened") log(`the escape hatch is open after batch ${(a.batches as bigint) - 1n}: every balance can now leave`);
  };

  /** Claims final payouts, pays the queue, and runs the escape hatch. Everything here is open to anyone. */
  const keeper = async () => {
    for (const [key, p] of payouts) {
      if (!((await read(d.rollup, "isFinal", [p.batch])) as boolean)) continue;
      if ((await read(d.rollup, "payoutClaimed", [(p.batch << 32n) | BigInt(p.opening.index)])) as boolean) continue;
      const o = p.opening;
      const r = await send(() => write(me, d.rollup, "claimPayout", [p.batch, o]));
      log(`claimed the payout of ${formatEther(o.payAmount)} QOR to ${o.payTo} from batch ${p.batch}: tx ${r.transactionHash}`);
      claimedPayouts.set(key, p);
      payouts.delete(key);
    }
    await rejectUnrevealed();
    await hatch();
    await payQueue();
  };

  /** A batch whose demanded data was not revealed in time is rejected, and its signer's bond slashed. Anyone may do it. */
  const rejectUnrevealed = async () => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    for (const [b, deadline] of demanded) {
      if (now <= deadline) continue;
      demanded.delete(b);
      const r = await send(() => write(me, d.rollup, "rejectUnrevealed", [b])).catch((e: unknown) => log(`batch ${b} was not rejected: ${errorText(e)}`));
      if (r) log(`rejected batch ${b}: its data was demanded and not revealed by ${deadline}. tx ${r.transactionHash}`);
    }
  };

  const hatch = async () => {
    if (!((await read(d.rollup, "hatchOpen")) as boolean)) {
      const head = (await read(d.rollup, "headInboxEnd")) as bigint;
      if (head >= ((await read(d.rollup, "inboxLength")) as bigint)) return;
      const waiting = await inboxAt(d.rollup, head);
      if (BigInt(Math.floor(Date.now() / 1000)) < waiting.time + ((await read(d.rollup, "hatchDelay")) as bigint)) return;
      const r = await send(() => write(me, d.rollup, "openHatch", [])).catch((e: unknown) => log(`the hatch is due but not open yet: ${errorText(e)}`));
      if (r) log(`opened the escape hatch: inbox entry ${head} waited past hatchDelay. tx ${r.transactionHash}`);
      return;
    }
    const last = snapshots.get(next - 1n);
    for (const [account, acct] of last?.entries() ?? []) {
      if (acct.balance === 0n || ((await read(d.rollup, "hatchExited", [account])) as boolean)) continue;
      const p = last!.proof(account);
      const r = await send(() => write(me, d.rollup, "hatchExit", [p]));
      log(`queued ${account}'s hatch exit of ${formatEther(p.balance)} QOR: tx ${r.transactionHash}`);
    }
    const start = (await read(d.rollup, "hatchInboxEnd")) as bigint;
    const length = (await read(d.rollup, "inboxLength")) as bigint;
    for (let k = start; k < length; k++) {
      const e = await inboxAt(d.rollup, k);
      if (e.kind !== 1 || ((await read(d.rollup, "refunded", [k])) as boolean)) continue;
      const r = await send(() => write(me, d.rollup, "refundDeposit", [k]));
      log(`queued the refund of deposit ${k} (${formatEther(e.amount)} QOR to ${e.account}): tx ${r.transactionHash}`);
    }
  };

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

  /**
   * Answers a claim on a promise kept in a batch this watchtower verified, so only broken
   * promises are ever paid. The sequencer answers too; watchers after the first wait their turn,
   * and an answer someone already gave fails its simulation and costs nothing.
   */
  const answer = async (id: Hex, txHash: Hex, upTo: bigint) => {
    for (const [b, v] of [...verified].filter(([k]) => k <= upTo)) {
      const o = openingsOf(d.rollup, v.header, v.plaintext)?.find((x) => x.txHash === txHash);
      if (!o) continue;
      await stagger(STAGGER_MS / 2);
      const r = await send(() => writeCourt(me, court, "answerPromise", [id, b, o])).catch(() => null);
      if (r) log(`answered the claim on promise ${id.slice(0, 10)}… with transition ${o.index} of batch ${b}: ${r.transactionHash}`);
      return;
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
      const events = parseEventLogs({ abi: exitGovernorAbi, logs }) as unknown as Event[];
      for (const ev of events) await onLog(ev);
      for (const ev of parseEventLogs({ abi: promiseCourtAbi, logs: await getLogs(court, fromBlock, head), eventName: "PromiseClaimed" })) {
        await answer(ev.args.id, ev.args.txHash, ev.args.batchIndex);
      }
      fromBlock = head + 1n;
    } catch (e) {
      log(`tick failed: ${errorText(e)}`);
    } finally {
      busy = false;
    }
  };
  log(`watching ${d.rollup} from block ${fromBlock}, serving on :${port}`);
  setInterval(tick, intervalMs);
  const runKeeper = () => keeper().catch((e: unknown) => log(`keeper failed: ${errorText(e)}`));
  setTimeout(() => setInterval(runKeeper, KEEPER_EVERY_MS), myIndex * STAGGER_MS);
  await tick();
}

/** Sends the contract call that matches a verdict. */
export async function challenge(actor: Actor, rollup: Address, b: bigint, v: Verdict) {
  switch (v.kind) {
    case "challengeTransition":
      return write(actor, rollup, "challengeTransition", [b, v.opening, v.pre, v.post, v.body, v.first, v.second, v.pubkey]);
    case "challengeLink":
      return write(actor, rollup, "challengeLink", [b, v.link, v.x, v.y]);
    case "challengeData":
      return write(actor, rollup, "challengeData", [b, v.salt, v.plaintext]);
    default:
      throw new Error(`nothing to challenge: ${v.kind}`);
  }
}
