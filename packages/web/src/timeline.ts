import { config } from "./config.js";
import { blockTime, syncEvents } from "./events.js";
import type { ContractEvent } from "./events.js";
import { ALARM, ago, cap, esc, FRAUD, plural, qor, utc, who } from "./format.js";

const WRONG_PAYOUT = 9;
const KIND_NAMES: Record<number, string> = { 2: "transfer", 3: "exit", 5: "policy change", 6: "freeze", 7: "unfreeze", 8: "cancellation" };

/** What the events before this one, oldest first, have shown. */
interface Seen {
  submittedAt: Map<bigint, bigint>;
  hatchOpened: boolean;
}

function describe(ev: ContractEvent, seen: Seen): { text: string; tone?: string } | null {
  switch (ev.eventName) {
    case "KeyBound":
      return { text: `${esc(who(ev.args.account))}'s ML-DSA-87 key bound: the contract now holds its hash, ${esc(ev.args.keyHash.slice(0, 12))}…` };
    case "DepositQueued":
      return {
        text: `Deposit of ${qor(ev.args.amount)} from ${esc(who(ev.args.depositor))}, inbox entry ${ev.args.inboxIndex}. For whom is sealed to the operators; the public sees only a commitment`,
      };
    case "ForcedTxQueued":
      return {
        tone: "warn",
        text: `${esc(who(ev.args.from))}'s signed ${KIND_NAMES[ev.args.kind] ?? "transaction"} queued on chain, past the sequencer, as inbox entry ${ev.args.inboxIndex}. The next batches must take it`,
      };
    case "BondPosted":
      return { text: `${esc(who(ev.args.from))} added ${qor(ev.args.amount)} to ${esc(who(ev.args.operator))}'s bond, now ${qor(ev.args.bond)}` };
    case "BondWithdrawn":
      return { text: `${esc(who(ev.args.operator))} withdrew its bond of ${qor(ev.args.amount)}: nothing it signed or vouched for can cost it any more` };
    case "SequencerReplaced":
      return {
        tone: "warn",
        text: `${esc(who(ev.args.operator))} took over as sequencer from ${esc(who(ev.args.previous))}, ${ev.args.reason === 2 ? "whose bond was below the minimum" : `which had left an inbox entry waiting past the takeover delay, and paid it a fine of ${qor(ev.args.fine)}`}. Era ${ev.args.era}`,
      };
    case "Slashed":
      return { tone: "bad", text: `${esc(who(ev.args.operator))}'s bond of ${qor(ev.args.amount)} slashed, for a batch it signed or vouched for` };
    case "BatchConvicted":
      return ev.args.reason === WRONG_PAYOUT
        ? {
            tone: "bad",
            text: `A payout in batch ${ev.args.index}, already final, proven a lie. ${qor(ev.args.slashed)} of bonds slashed. The batch's state is honest, so it stays; the lie can never be claimed, and the payout it should have made is queued instead`,
          }
        : {
            tone: "bad",
            text: `Batch ${ev.args.index}, already final and vouched for, proven wrong: ${FRAUD[ev.args.reason] ?? `reason ${ev.args.reason}`}. ${qor(ev.args.slashed)} of bonds slashed. Nobody can build on a state that lied, so it and every later batch are dropped and the rollup closes at batch ${ev.args.index - 1n}`,
          };
    case "PayoutCorrected":
      return { tone: "ok", text: `Payout ${ev.args.claimId} queued in place of the lie at transition ${ev.args.position} of batch ${ev.args.batchIndex}, to the destination the exit named` };
    case "ClaimVoided":
      return { tone: "warn", text: `Payout ${ev.args.claimId} voided: a conviction undid what it would have paid (${qor(ev.args.dropped)} not paid)` };
    case "DataDemanded":
      return { tone: "warn", text: `${esc(who(ev.args.reader))} could not open batch ${ev.args.index} and signed a demand for its data` };
    case "HatchPoolFunded":
      return { text: `The hatch opened: ${esc(who(ev.args.sequencer))}'s bond of ${qor(ev.args.amount)} now pays whoever queues the exits` };
    case "HatchRewardPaid":
      return { text: `${esc(who(ev.args.to))} paid ${qor(ev.args.amount)} from the hatch pool for queueing an exit or a refund` };
    case "BatchSubmitted":
      seen.submittedAt.set(ev.args.index, ev.blockNumber);
      return {
        text: `Batch ${ev.args.index}: ${plural(ev.args.txCount, "transition")}, signed by ${esc(who(ev.args.signer))}'s ML-DSA-87 key. Books: ${qor(ev.args.supply)} in accounts + ${qor(ev.args.exited)} sent out`,
      };
    case "BatchAttested":
      return { tone: "ok", text: `${esc(who(ev.args.signer))} opened and replayed batch ${ev.args.index} and vouched for it with an ML-DSA-87 signature` };
    case "BatchRejected": {
      const from = seen.submittedAt.get(ev.args.index);
      const caught = from === undefined ? "" : ` ${plural(ev.blockNumber - from, "block")} after it landed`;
      return {
        tone: "bad",
        text: `Batch ${ev.args.index} proven wrong${caught}: ${FRAUD[ev.args.reason] ?? `reason ${ev.args.reason}`}. ${qor(ev.args.slashed)} bond slashed, half to ${esc(who(ev.args.challenger))}`,
      };
    }
    case "AlarmRaised":
      return { tone: "warn", text: `${esc(who(ev.args.watcher))} froze payouts (${ALARM[ev.args.reason] ?? ev.args.reason}) until ${utc(Number(ev.args.frozenUntil))}` };
    case "Resumed":
      return { tone: "ok", text: `Payouts resumed with every watcher's signature (freeze ${ev.args.freezeCount})` };
    case "RevealDemanded":
      return { tone: "warn", text: `Reveal demanded for batch ${ev.args.index} by ${utc(Number(ev.args.deadline))}` };
    case "PlaintextRevealed":
      return { text: `Batch ${ev.args.index}'s data revealed` };
    case "PayoutQueued":
      return { text: `Payout ${ev.args.claimId} queued: ${qor(ev.args.amount)} to ${esc(who(ev.args.to))}` };
    case "ExitClaimed":
      return { text: `Payout ${ev.args.claimId} is transition ${ev.args.position} of final batch ${ev.args.batchIndex}. The claim shows where the QOR goes, not who sent it` };
    case "ExitPaid": {
      const rest = ev.args.remaining > 0n ? `; ${qor(ev.args.remaining)} still to pay` : "";
      const credited = ev.args.credited ? " (credited: the transfer was refused)" : "";
      return { tone: "ok", text: `Paid ${qor(ev.args.amount)} to ${esc(who(ev.args.to))} for payout ${ev.args.claimId}${rest}${credited}` };
    }
    case "ClaimVetoed":
      return { tone: "warn", text: `Payout ${ev.args.claimId} dropped by every watcher's signature (${qor(ev.args.dropped)})` };
    case "OwedWithdrawn":
      return { tone: "ok", text: `${esc(who(ev.args.account))} withdrew ${qor(ev.args.amount)} owed to it` };
    case "HatchOpened": {
      const moved = seen.hatchOpened;
      seen.hatchOpened = true;
      const at = ev.args.batches - 1n;
      return moved
        ? { tone: "bad", text: `The hatch moved back to batch ${at}, the newest one standing. Hatch exits taken from the lying state are void, and every balance at batch ${at} can leave again` }
        : { tone: "bad", text: `Escape hatch opened. The rollup is closed at batch ${at}, the newest one a second bonded operator vouched for, and every balance there can now leave` };
    }
    case "HatchExitQueued":
      return { tone: "ok", text: `Hatch exit queued for ${esc(who(ev.args.account))} as payout ${ev.args.claimId}` };
    case "DepositRefunded":
      return { tone: "ok", text: `Deposit ${ev.args.inboxIndex}, which no batch took, refunded as payout ${ev.args.claimId}` };
    case "PromisePaid":
      return { tone: "bad", text: `A broken promise paid from the sequencer's bond: ${qor(ev.args.amount)} to ${esc(who(ev.args.to))}, payout ${ev.args.claimId}` };
    case "PromiseClaimed":
      return {
        tone: "warn",
        text: `A claim that the sequencer broke its promise to include a ${qor(ev.args.amount)} payment to ${esc(who(ev.args.to))} by batch ${ev.args.batchIndex}. Anyone may answer it until ${utc(Number(ev.args.deadline))}`,
      };
    case "PromiseKept":
      return { tone: "ok", text: `The claim was answered: the promised payment is in batch ${ev.args.batchIndex}, so the bond pays nothing` };
    case "PromiseBroken":
      return { tone: "bad", text: `Nobody showed the promise was kept: ${qor(ev.args.paid)} queued from the bond as payout ${ev.args.claimId}` };
    default:
      return null;
  }
}

/** Renders every event into `el`, newest first, and the newest few into `recent`. */
export async function renderTimeline(el: HTMLElement, recent: HTMLElement, timed = 40, recentCount = 6) {
  const seen: Seen = { submittedAt: new Map(), hatchOpened: false };
  const items = (await syncEvents())
    .map((ev) => ({ ev, d: describe(ev, seen) }))
    .filter((x): x is { ev: ContractEvent; d: { text: string; tone?: string } } => x.d !== null)
    .reverse();
  const times = await Promise.all(items.slice(0, timed).map((x) => blockTime(x.ev.blockNumber)));
  const item = ({ ev, d }: (typeof items)[number], i: number, withHash: boolean) =>
    `<li class="${d.tone ?? ""}"><i class="mark"></i>` +
    `<span class="what"><span>${cap(d.text)}</span>${withHash ? `<code title="cast receipt ${ev.transactionHash} --rpc-url ${config.evmRpc}">${ev.transactionHash}</code>` : ""}</span>` +
    `<time>${i < timed ? ago(times[i]!) : ""}<small>block ${ev.blockNumber}</small></time></li>`;
  const empty = `<p class="muted">No events yet.</p>`;
  el.innerHTML = items.length ? `<ol class="feed">${items.map((x, i) => item(x, i, true)).join("")}</ol>` : empty;
  recent.innerHTML = items.length ? `<ol class="feed compact">${items.slice(0, recentCount).map((x, i) => item(x, i, false)).join("")}</ol>` : empty;
}
