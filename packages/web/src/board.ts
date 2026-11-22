import { maxUint256 } from "viem";
import type { Hex } from "@exitgov/core";
import { api, client, config, ops, rollup } from "./config.js";
import { esc, plural, qor, utc, who } from "./format.js";

export interface BoardState {
  batchCount: bigint;
  latestFinal: bigint;
  queueHead: bigint;
  refillPerHour: bigint;
}

/** The newest final batch, or -1 when none is. Finality runs in order, so search down from the top. */
export async function latestFinalBatch(count?: bigint): Promise<bigint> {
  for (let b = (count ?? (await rollup.read.batchCount())) - 1n; b >= 0n; b--) if (await rollup.read.isFinal([b])) return b;
  return -1n;
}

const minutes = (s: number) => (s < 90 ? `${Math.max(1, s)} s` : `${Math.ceil(s / 60)} min`);

/** Why the newest batch is not final yet, and when it will be. */
async function pending(newest: bigint, attested: bigint, now: number, blockedFrom: bigint): Promise<string> {
  if (newest >= blockedFrom) return `batches from ${blockedFrom} on wait for their data to be revealed`;
  const [b, fast, slow] = await Promise.all([rollup.read.getBatch([newest]), rollup.read.challengePeriod(), rollup.read.slowPeriod()]);
  if (newest < attested) {
    return `batch ${newest}, vouched for by ${who(b.attester)}, is final in ${minutes(Number(b.submittedAt + fast) - now)}`;
  }
  return `nobody has vouched for batch ${newest} yet, so it waits the long window: final in ${minutes(Number(b.submittedAt + slow) - now)} unless attested`;
}

export async function renderBoard(el: HTMLElement): Promise<BoardState> {
  const [escrow, active, era, budget, frozenUntil, batchCount, attested, inboxLength, inboxEnd, claimCount, queueHead, headState, blockedFrom, hatchOpen, block] =
    await Promise.all([
      rollup.read.escrow(),
      ops.read.sequencer(),
      ops.read.era(),
      rollup.read.budgetNow(),
      rollup.read.frozenUntil(),
      rollup.read.batchCount(),
      rollup.read.attestedCount(),
      rollup.read.inboxLength(),
      rollup.read.headInboxEnd(),
      rollup.read.claimCount(),
      rollup.read.queueHead(),
      rollup.read.headState(),
      rollup.read.blockedFrom(),
      rollup.read.hatchOpen(),
      client.getBlock(),
    ]);
  const [available, capacity, refillPerHour] = budget;
  const head = batchCount > 0n ? await rollup.read.getBatch([batchCount - 1n]) : null;
  const [supply, exited] = [head?.supply ?? 0n, head?.exited ?? 0n];
  const [bonds, minBond, hatchPool, room, reserve] = await Promise.all([
    Promise.all(config.operators.map((o) => ops.read.bondOf([o]))),
    ops.read.minBond(),
    ops.read.hatchPool(),
    ops.read.depositRoom(),
    rollup.read.reserve(),
  ]);
  const activeOperator = active.toLowerCase();
  const operatorList = config.operators
    .map((o, i) => `${o === activeOperator ? "<b>" : ""}${esc(who(o))}${o === activeOperator ? " (active)</b>" : ""} ${qor(bonds[i]!)}`)
    .join(", ");
  const now = Number(block.timestamp);
  const frozen = Number(frozenUntil) > now;
  const latestFinal = await latestFinalBatch(batchCount);
  const note = latestFinal < batchCount - 1n ? await pending(batchCount - 1n, attested, now, blockedFrom) : "";
  const waiting = inboxLength - inboxEnd;
  const inboxNote = hatchOpen
    ? "No batch will take the rest: the hatch refunds each deposit no batch took, and pays every balance in full"
    : "A batch may not leave one waiting long. If the sequencer leaves one waiting, a bonded watcher takes over; if every operator stops, anyone can open the escape hatch";

  const watchers = await Promise.all(
    config.watchtowerApis.map(async (url, i) => {
      try {
        const s = await api<{ verified: string; state: Hex }>(url, "/status");
        const agrees = s.state === headState;
        return `<li><span class="pill ${agrees ? "ok" : "bad"}">${agrees ? "agrees" : "differs"}</span> watchtower ${i + 1} verified ${esc(s.verified)} batches and reached the chain's state <code>${esc(s.state.slice(0, 14))}…</code></li>`;
      } catch {
        return `<li><span class="pill mute">offline</span> watchtower ${i + 1} is not reachable from this page (${esc(url)})</li>`;
      }
    }),
  );

  const pct = capacity === 0n ? 0 : Number((available * 1000n) / capacity) / 10;
  el.innerHTML = `
    <div class="stats">
      <div class="stat"><span>Escrow</span><b>${qor(escrow)}</b><small>QOR the bridge holds for the rollup${hatchOpen ? "" : room === maxUint256 ? "" : `; it takes ${qor(room)} more before the operators must bond more`}</small></div>
      <div class="stat"><span>Books</span><b>${qor(supply)}</b><small>in accounts, plus ${qor(exited)} sent out, equals the ${qor(supply + exited)} deposited. The contract refuses a batch whose books do not balance</small></div>
      <div class="stat"><span>Can leave right now</span><b>${qor(available)}</b>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <small>of ${qor(capacity)} at most, refilling ${qor(refillPerHour)} an hour</small></div>
      <div class="stat ${frozen || hatchOpen ? "alert" : ""}"><span>Payouts</span><b>${hatchOpen ? "Hatch open" : frozen ? "Frozen" : "Open"}</b>
        <small>${hatchOpen ? "the rollup is closed; every balance leaves through the budget" : frozen ? `by a watcher's signed alarm, until ${utc(Number(frozenUntil))}` : "no watcher alarm in force"}</small></div>
    </div>
    <ul class="facts">
      <li>${batchCount} live batches, ${attested} vouched for; latest final: ${latestFinal >= 0n ? `batch ${latestFinal}` : "none yet"}${note ? `; ${esc(note)}` : ""}</li>
      <li>Inbox: ${inboxEnd} of ${inboxLength} deposits and forced exits taken into batches${waiting > 0n ? `, ${waiting} waiting` : ""}. ${inboxNote}</li>
      <li>${claimCount} payouts claimed, ${queueHead} paid or voided. An exit is paid only from a batch a second bonded operator vouched for${reserve > 0n ? `; ${qor(reserve)} of slashed bonds is held in reserve to repair what a convicted batch did` : ""}.</li>
      <li>Sequencer: ${esc(who(activeOperator))}${era > 0n ? `, after ${plural(era, "takeover")}` : ""}. Operators and their bonds: ${operatorList}; each needs ${qor(minBond)} to sequence or vouch, a minimum that grows with the escrow. A bond is lost to a fraud proof against a batch its operator signed or vouched for, even after the batch is final, and pays the promises that operator breaks${hatchPool > 0n ? `. The last sequencer's ${qor(hatchPool)} pays whoever queues the hatch exits` : ""}</li>
      <li>Readers: ${config.readers.map((r) => esc(who(r))).join(", ")}. They read every batch and can demand the data of one they cannot open; they cannot freeze, vouch or move funds</li>
      <li>block ${block.number}, read just now from <code>${esc(config.evmRpc)}</code></li>
    </ul>
    <ul class="facts">${watchers.join("")}</ul>`;
  return { batchCount, latestFinal, queueHead, refillPerHour };
}
