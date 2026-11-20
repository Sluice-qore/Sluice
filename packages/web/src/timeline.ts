import { config } from "./config.js";
import { blockTime, syncEvents } from "./events.js";
import type { ContractEvent } from "./events.js";
import { ALARM, ago, esc, FRAUD, qor, utc, who } from "./format.js";

const plural = (n: bigint | number, word: string) => `${n} ${word}${BigInt(n) === 1n ? "" : "s"}`;

function describe(ev: ContractEvent, submittedAt: Map<bigint, bigint>): { text: string; tone?: string } | null {
  switch (ev.eventName) {
    case "KeyBound":
      return { text: `${esc(who(ev.args.account))}'s ML-DSA-87 key bound: the contract now holds its hash, ${esc(ev.args.keyHash.slice(0, 12))}…` };
    case "DepositQueued":
      return { text: `Deposit of ${qor(ev.args.amount)} from ${esc(who(ev.args.account))}` };
    case "BondPosted":
      return { text: `${esc(who(ev.args.from))} bonded ${qor(ev.args.amount)}; the bond is now ${qor(ev.args.bond)}` };
    case "BatchSubmitted":
      submittedAt.set(ev.args.index, ev.blockNumber);
      return { text: `Batch ${ev.args.index} submitted with ${plural(ev.args.txCount, "transition")}, signed by the sequencer's ML-DSA-87 key` };
    case "BatchRejected": {
      const from = submittedAt.get(ev.args.index);
      const caught = from === undefined ? "" : ` ${plural(ev.blockNumber - from, "block")} after it landed`;
      return {
        tone: "bad",
        text: `Batch ${ev.args.index} proven wrong${caught}: ${FRAUD[ev.args.reason] ?? `reason ${ev.args.reason}`}. ${qor(ev.args.slashed)} bond slashed, half to ${esc(who(ev.args.challenger))}`,
      };
    }
    case "AlarmRaised":
      return {
        tone: "warn",
        text: `${esc(who(ev.args.watcher))} froze payouts (${ALARM[ev.args.reason] ?? ev.args.reason}) until ${utc(Number(ev.args.frozenUntil))}`,
      };
    case "Resumed":
      return { tone: "ok", text: `Payouts resumed with every watcher's signature (freeze ${ev.args.freezeCount})` };
    case "RevealDemanded":
      return { tone: "warn", text: `Reveal demanded for batch ${ev.args.index} by ${utc(Number(ev.args.deadline))}` };
    case "PlaintextRevealed":
      return { text: `Batch ${ev.args.index}'s data revealed` };
    case "ExitQueued":
      return { text: `Exit claim ${ev.args.claimId}: ${qor(ev.args.amount)} for ${esc(who(ev.args.account))}, proven against batch ${ev.args.batchIndex}` };
    case "ExitPaid": {
      const rest = ev.args.remaining > 0n ? `; ${qor(ev.args.remaining)} still to pay` : "";
      const credited = ev.args.credited ? " (credited: the transfer was refused)" : "";
      return { tone: "ok", text: `Paid ${qor(ev.args.amount)} to ${esc(who(ev.args.account))} for claim ${ev.args.claimId}${rest}${credited}` };
    }
    case "ClaimVetoed":
      return { tone: "warn", text: `Claim ${ev.args.claimId} dropped by every watcher's signature (${qor(ev.args.dropped)})` };
    case "OwedWithdrawn":
      return { tone: "ok", text: `${esc(who(ev.args.account))} withdrew ${qor(ev.args.amount)} owed to it` };
    default:
      return null;
  }
}

/** Every event, newest first. Only the newest `timed` get a time, which costs a block read each. */
export async function renderTimeline(el: HTMLElement, timed = 40) {
  const submittedAt = new Map<bigint, bigint>();
  const items = (await syncEvents())
    .map((ev) => ({ ev, d: describe(ev, submittedAt) }))
    .filter((x): x is { ev: ContractEvent; d: { text: string; tone?: string } } => x.d !== null)
    .reverse();
  const times = await Promise.all(items.slice(0, timed).map((x) => blockTime(x.ev.blockNumber)));
  el.innerHTML = items.length
    ? `<ol class="timeline">${items
        .map(
          ({ ev, d }, i) =>
            `<li class="${d.tone ?? ""}"><span class="when">${i < timed ? `${ago(times[i]!)}<br>` : ""}<small>block ${ev.blockNumber}</small></span>` +
            `<span class="what">${d.text}<br><code title="cast receipt ${ev.transactionHash} --rpc-url ${config.evmRpc}">${ev.transactionHash}</code></span></li>`,
        )
        .join("")}</ol>`
    : "<p>No events yet.</p>";
}
