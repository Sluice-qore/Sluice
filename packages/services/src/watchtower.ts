import { bytesToHex, decodeFunctionData, formatEther, parseEventLogs } from "viem";
import type { Hex, Log } from "viem";
import {
  alarmText,
  attestText,
  demandText,
  checkBatch,
  decodePlaintext,
  exitGovernorAbi,
  hatchAbi,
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
  ZERO32,
} from "@exitgov/core";
import type { Address, BatchHeader, Opening, Verdict } from "@exitgov/core";
import { errorText, getLogs, publicClient, read, readHatch, readOps, write, writeCourt, writeHatch, writeOps } from "./chain.js";
import { diana, loadDeployment, windowTargets } from "./config.js";
import { addressParam, HttpError, serve } from "./http.js";
import { loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { txQueue, WINDOW_UQOR } from "./native.js";
import { BoundKeys, convictedPayouts, inboxAt, inboxRange, openBatch, registryKey, senders } from "./rollup.js";
import { runSequencer } from "./sequencer.js";
import { Sessions } from "./signin.js";

const REASON_INVARIANT = 1;
const REASON_DATA_UNAVAILABLE = 2;
const FRAUD_WRONG_PAYOUT = 9;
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
  const ops = d.operators!;
  const hatchAt = d.hatch!;
  const watcherIndex = d.watchers.map((w) => w.toLowerCase()).indexOf(me.evm);
  const isWatcher = watcherIndex >= 0;
  // Watchtowers act in turn: the watchers in order, then the readers.
  const myIndex = isWatcher ? watcherIndex : d.watchers.length + Math.max(0, (d.readers ?? []).map((r) => r.toLowerCase()).indexOf(me.evm));
  const stagger = (ms: number) => new Promise((r) => setTimeout(r, ms * myIndex));

  let state = new RollupState(d.rollup);
  const snapshots = new Map<bigint, RollupState>();
  let next = 0n; // the next batch index to verify
  const unreadable = new Map<bigint, { header: BatchHeader; signer: Address; block: bigint }>();
  /** Batches found wrong, kept to replay again once a payout in one is convicted after it was final. */
  const wrong = new Map<bigint, { header: BatchHeader; signer: Address; salt: Hex; plaintext: Hex; block: bigint }>();
  const alarmed = new Set<string>();
  /** Batches whose data a watcher demanded, by their reveal deadline. */
  const demanded = new Map<bigint, bigint>();
  const payouts = new Map<string, Payout>();
  const claimedPayouts = new Map<string, Payout>();
  /** Each exit claim's batch and position, to tell an honest claim from one a lying batch queued. */
  const exitClaims = new Map<bigint, { batch: bigint; key: string }>();
  /** The batches this watchtower verified, to answer claims on promises they kept. */
  const verified = new Map<bigint, { header: BatchHeader; plaintext: Hex; signer: Address }>();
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

  /**
   * A watcher's signed alarm. A reader cannot freeze payouts; for unreadable data it signs a demand
   * instead, which starts the same reveal obligation (SPEC section 12).
   */
  const alarm = async (b: bigint, reason: number, why: string) => {
    const key = `${b}:${reason}`;
    if (alarmed.has(key)) return;
    alarmed.add(key);
    if (!isWatcher) {
      if (reason !== REASON_DATA_UNAVAILABLE) return log(`batch ${b}: ${why}; a reader cannot freeze payouts`);
      const data = ((await read(d.rollup, "getBatch", [b])) as { dataHash: Hex }).dataHash;
      const sig = signText(me.pq, diana.chainId, demandText(d.rollup, me.evm, b, data));
      const r = await send(() => write(me, d.rollup, "demandReveal", [b, me.evm, bytesToHex(me.pq.publicKey), sig]));
      return log(`demanded the data of batch ${b} (${why}): block ${r.blockNumber}, tx ${r.transactionHash}`);
    }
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

  /**
   * Vouch for a verified batch, once, if it is the next one to be attested, another operator signed
   * it, and this watcher's bond can stand behind it (SPEC section 10).
   */
  const attest = async (h: BatchHeader, signer: Address) => {
    if (!isWatcher || signer.toLowerCase() === me.evm) return;
    if (!((await readOps(ops, "bonded", [me.evm])) as boolean)) return log(`not vouching for batch ${h.index}: this watcher's bond is below the minimum`);
    await stagger(STAGGER_MS / 2);
    if (((await read(d.rollup, "attestedCount")) as bigint) !== h.index || !(await stillLive(h))) return;
    const post = stateDigest(headerState(h));
    const sig = signText(me.pq, diana.chainId, attestText(d.rollup, me.evm, h.index, post, h.dataHash));
    const r = await send(() => writeOps(me, ops, "attest", [h.index, me.evm, bytesToHex(me.pq.publicKey), sig]));
    log(`attested batch ${h.index}: block ${r.blockNumber}, tx ${r.transactionHash}`);
  };

  const verify = async (header: BatchHeader, signer: Address, salt: Hex, plaintext: Hex, block: bigint) => {
    const b = header.index;
    const entries = await inboxRange(d.rollup, header.inboxStart, header.inboxEnd);
    await keys.load(senders(plaintext));
    const check = (convicted?: (i: number) => boolean): Verdict =>
      checkBatch({ state, rules: keys.rules(), header, salt, plaintext, inbox: (i) => entries.find((e) => e.index === i), convicted });
    let v = check();
    // Payouts already convicted were repaired on chain; each one left is convicted in turn.
    if (v.kind === "challengeTransition" && v.payoutOnly) {
      const convicted = await convictedPayouts(d.rollup, b, header.txCount);
      v = check((i) => convicted.has(i));
    }
    if (v.kind === "ok") {
      state = v.next;
      snapshots.set(b, state.clone());
      verified.set(b, { header, plaintext, signer });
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
    wrong.set(b, { header, signer, salt, plaintext, block });
    // A wrong batch that is settled, final and vouched for, is convicted rather than dropped (SPEC
    // section 11): a payout lie is repaired, and a state lie closes the rollup at the batch before
    // it, or moves the hatch back there if it is already open. Any other wrong batch is dropped.
    const [final, attested] = (await Promise.all([read(d.rollup, "isFinal", [b]), read(d.rollup, "attestedCount")])) as [boolean, bigint];
    const settled = final && b < attested;
    const payoutOnly = v.kind === "challengeTransition" && v.payoutOnly === true;
    // Watchers after the first wait their turn, so two do not send the same proof and one revert.
    await stagger(STAGGER_MS / 2);
    if (!(await stillLive(header))) return log(`batch ${b} was rejected on another watcher's proof`);
    const r = await send(() => challenge(me, d.rollup, b, v)).catch((e: unknown) => {
      if (settled && errorText(e).includes("AlreadyConvicted")) return null;
      throw e;
    });
    if (!r) return log(`that lie in batch ${b} was already convicted`);
    const [submitted, caught] = await Promise.all([publicClient.getBlock({ blockNumber: block }), publicClient.getBlock({ blockNumber: r.blockNumber })]);
    const what = !settled ? `challenged${final ? " unvouched final" : ""} batch` : payoutOnly ? "convicted a payout in settled batch" : "convicted the state of settled batch";
    log(`${what} ${b}: block ${r.blockNumber}, ${r.blockNumber - block} blocks and ${caught.timestamp - submitted.timestamp} s after it landed, tx ${r.transactionHash}`);
  };

  /**
   * Batch b and every later one are gone: back to the state before them. Catching up on history, a
   * drop beyond what this watchtower verified, say after it convicted an earlier batch, changes nothing.
   */
  const rollBack = (b: bigint) => {
    if (b >= next) return;
    state = b === 0n ? new RollupState(d.rollup) : snapshots.get(b - 1n)!.clone();
    for (const k of [...snapshots.keys()]) if (k >= b) snapshots.delete(k);
    for (const k of [...unreadable.keys()]) if (k >= b) unreadable.delete(k);
    for (const k of [...verified.keys()]) if (k >= b) verified.delete(k);
    for (const [k, p] of payouts) if (p.batch >= b) payouts.delete(k);
    for (const k of [...demanded.keys()]) if (k >= b) demanded.delete(k);
    next = b;
  };

  const onLog = async (ev: Event) => {
    const a = ev.args;
    if (ev.eventName === "BatchRejected") {
      const b = a.index as bigint;
      log(`batch ${b} rejected (reason ${a.reason}); rolling back`);
      return rollBack(b);
    }
    if (ev.eventName === "BatchConvicted") {
      const b = a.index as bigint;
      const slashed = formatEther(a.slashed as bigint);
      if (Number(a.reason) !== FRAUD_WRONG_PAYOUT) {
        log(`settled batch ${b} convicted (reason ${a.reason}): ${slashed} QOR slashed; the rollup closes at the batch before it`);
        return rollBack(b);
      }
      log(`a payout in settled batch ${b} convicted: ${slashed} QOR slashed; the contract voids the lie and queues the right payout`);
      const w = wrong.get(b);
      if (!w || next !== b) return;
      await verify(w.header, w.signer, w.salt, w.plaintext, w.block);
      if (next > b) log(`followed past batch ${b}: its state is honest`);
      return;
    }
    if (ev.eventName === "PayoutCorrected") {
      log(`payout ${a.claimId} queued in place of the lie at transition ${a.position} of batch ${a.batchIndex}`);
      return;
    }
    if (ev.eventName === "ClaimVoided") {
      log(`claim ${a.claimId} voided: ${formatEther(a.dropped as bigint)} QOR of it will not be paid`);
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
      exitClaims.set(a.claimId as bigint, { batch: a.batchIndex as bigint, key });
      const p = payouts.get(key);
      if (p) {
        claimedPayouts.set(key, p);
        payouts.delete(key);
      }
      return;
    }
    if (ev.eventName === "HatchOpened") {
      // Opening drops the batches nobody vouched for, and that has no event of its own.
      const n = a.batches as bigint;
      log(`the escape hatch state is batch ${n - 1n}: every balance there can now leave`);
      if (next > n) {
        log(`batches ${n} to ${next - 1n} are dropped with it; rolling back`);
        rollBack(n);
      }
    }
  };

  /** Claims final payouts, pays the queue, and runs the escape hatch. Everything here is open to anyone. */
  const keeper = async () => {
    for (const [key, p] of payouts) {
      if (!((await read(d.rollup, "isFinal", [p.batch])) as boolean)) continue;
      // Only a batch a second bonded operator vouched for pays out (SPEC section 13).
      if (p.batch >= ((await read(d.rollup, "attestedCount")) as bigint)) continue;
      if (((await read(d.rollup, "payoutClaim", [(p.batch << 32n) | BigInt(p.opening.index)])) as bigint) !== 0n) continue;
      const o = p.opening;
      const r = await send(() => write(me, d.rollup, "claimPayout", [p.batch, o]));
      log(`claimed the payout of ${formatEther(o.payAmount)} QOR to ${o.payTo} from batch ${p.batch}: tx ${r.transactionHash}`);
      claimedPayouts.set(key, p);
      payouts.delete(key);
    }
    await vouchBehind();
    await rejectUnrevealed();
    await hatch();
    await payQueue();
  };

  /**
   * Vouches go in order, so a batch nobody vouched for when it arrived, say while this watcher's
   * bond was short, would hold back every later one. Vouch for the oldest one this watchtower verified.
   */
  const vouchBehind = async () => {
    const v = verified.get((await read(d.rollup, "attestedCount")) as bigint);
    if (v) await attest(v.header, v.signer);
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

  /**
   * Opens the hatch when every operator has stopped, and once it is open, by that or by a
   * conviction, carries every account and unbatched deposit out (SPEC section 15).
   */
  const hatch = async () => {
    if (!((await read(d.rollup, "hatchOpen")) as boolean)) {
      const head = (await read(d.rollup, "headInboxEnd")) as bigint;
      if (head >= ((await read(d.rollup, "inboxLength")) as bigint)) return;
      const waiting = await inboxAt(d.rollup, head);
      if (BigInt(Math.floor(Date.now() / 1000)) < waiting.time + ((await readHatch(hatchAt, "hatchDelay")) as bigint)) return;
      const r = await send(() => writeHatch(me, hatchAt, "open", [])).catch((e: unknown) => log(`the hatch is due but not open yet: ${errorText(e)}`));
      if (r) log(`opened the escape hatch: inbox entry ${head} waited past hatchDelay. tx ${r.transactionHash}`);
      return;
    }
    const last = snapshots.get(next - 1n);
    const [root, standing] = (await Promise.all([readHatch(hatchAt, "root"), readHatch(hatchAt, "batches")])) as [Hex, bigint];
    if (last && last.opening().accountsRoot !== root) return log("the hatch state is not the state this watchtower holds");
    for (const [account, acct] of last?.entries() ?? []) {
      if (acct.balance === 0n || ((await readHatch(hatchAt, "exitedAt", [account])) as bigint) === standing) continue;
      const p = last!.proof(account);
      const r = await send(() => writeHatch(me, hatchAt, "hatchExit", [p]));
      log(`queued ${account}'s hatch exit of ${formatEther(p.balance)} QOR: tx ${r.transactionHash}`);
    }
    const start = (await readHatch(hatchAt, "inboxEnd")) as bigint;
    const length = (await read(d.rollup, "inboxLength")) as bigint;
    for (let k = start; k < length; k++) {
      const e = await inboxAt(d.rollup, k);
      if (e.kind !== 1 || ((await readHatch(hatchAt, "refunded", [k])) as boolean)) continue;
      const r = await send(() => writeHatch(me, hatchAt, "refundDeposit", [k]));
      log(`queued the refund of deposit ${k} (${formatEther(e.amount)} QOR to ${e.account}): tx ${r.transactionHash}`);
    }
  };

  /**
   * How many claims from the head of the queue this watchtower will pay: up to the first exit claim
   * it cannot account for. Such a claim, from a batch it replayed, pays what the batch does not
   * honestly record, so it raises an alarm instead and the watchers can veto it.
   */
  const payableSteps = async (): Promise<bigint> => {
    // A hatch exit pays a balance in the hatch state, which this watchtower cannot account for
    // claim by claim: pay none until the hatch state is one it verified, or a lie could be paid
    // before it is convicted and the hatch moves back.
    if ((await read(d.rollup, "hatchOpen")) as boolean) {
      const [root, standing] = (await Promise.all([readHatch(hatchAt, "root"), readHatch(hatchAt, "batches")])) as [Hex, bigint];
      const mine = standing === 0n ? ZERO32 : snapshots.get(standing - 1n)?.opening().accountsRoot;
      if (mine !== root) return 0n;
    }
    const [head, count] = (await Promise.all([read(d.rollup, "queueHead"), read(d.rollup, "claimCount")])) as [bigint, bigint];
    let steps = 0n;
    for (let i = head; i < count && steps < 16n; i++, steps++) {
      const exit = exitClaims.get(i);
      if (!exit || claimedPayouts.has(exit.key)) continue;
      const [, vetoed] = (await read(d.rollup, "claims", [i])) as readonly [Address, boolean, bigint, bigint];
      if (vetoed) continue;
      if (exit.batch < next) await alarm(exit.batch, REASON_INVARIANT, `claim ${i} pays what batch ${exit.batch} does not honestly record`);
      break;
    }
    return steps;
  };

  /**
   * Pays queued exits from the budget: a nearly full bucket, or whatever empties the queue. Smaller
   * payouts only spend gas, and processQueue does not revert when there is nothing to pay. Never
   * past a claim this watchtower cannot account for.
   */
  const payQueue = async () => {
    if (BigInt(Math.floor(Date.now() / 1000)) < ((await read(d.rollup, "frozenUntil")) as bigint)) return;
    const steps = await payableSteps();
    if (steps === 0n) return;
    const worthIt = async () => {
      const [{ result }, [available, capacity]] = await Promise.all([
        publicClient.simulateContract({ address: d.rollup, abi: exitGovernorAbi, functionName: "processQueue", args: [steps], account: me.evm }),
        read(d.rollup, "budgetNow") as Promise<readonly [bigint, bigint, bigint]>,
      ]);
      return result > 0n && (result < available || available * 20n >= capacity * 19n);
    };
    if (!(await worthIt())) return;
    const r = await send(async () => ((await worthIt()) ? write(me, d.rollup, "processQueue", [steps]) : null));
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
      const [logs, hatchLogs] = await Promise.all([getLogs(d.rollup, fromBlock, head), getLogs(hatchAt, fromBlock, head)]);
      const events = [...parseEventLogs({ abi: exitGovernorAbi, logs }), ...parseEventLogs({ abi: hatchAbi, logs: hatchLogs })] as unknown as Event[];
      // In chain order: a closing conviction comes before the hatch it opens.
      events.sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex! - y.logIndex! : Number(x.blockNumber! - y.blockNumber!)));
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
  // Claims and payments are open to all, so each watchtower keeps its own slot of every minute of
  // the clock: the first one's transactions land before the next one simulates, and nothing it
  // finds done is sent again. Slots follow the wall clock, not start times, so they hold when
  // processes start together or are paused (EVIDENCE row 99).
  const slots = d.watchers.length + (d.readers ?? []).length;
  const untilMySlot = () => {
    const offset = Math.floor((myIndex * KEEPER_EVERY_MS) / slots);
    return (offset - (Date.now() % KEEPER_EVERY_MS) + KEEPER_EVERY_MS) % KEEPER_EVERY_MS;
  };
  const runKeeper = async () => {
    await keeper().catch((e: unknown) => log(`keeper failed: ${errorText(e)}`));
    setTimeout(runKeeper, untilMySlot() || KEEPER_EVERY_MS);
  };
  // The keeper acts on what the replay found, so it starts once the history is replayed.
  await tick();
  setTimeout(runKeeper, untilMySlot());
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
