import { maxUint256 } from "viem";
import type { Hex } from "@exitgov/core";
import { api, client, config, ops, rollup } from "./config.js";
import { cap, esc, plural, qor, short, utc, who } from "./format.js";

/** The newest final batch, or -1 when none is. Finality runs in order, so search down from the top. */
export async function latestFinalBatch(count?: bigint): Promise<bigint> {
  for (let b = (count ?? (await rollup.read.batchCount())) - 1n; b >= 0n; b--) if (await rollup.read.isFinal([b])) return b;
  return -1n;
}

interface Watchtower {
  url: string;
  verified?: string;
  state?: Hex;
}

export interface Board {
  block: bigint;
  now: number;
  escrow: bigint;
  room: bigint;
  available: bigint;
  capacity: bigint;
  refillPerHour: bigint;
  frozenUntil: number;
  hatchOpen: boolean;
  batchCount: bigint;
  attested: bigint;
  latestFinal: bigint;
  pending: string;
  inboxLength: bigint;
  inboxEnd: bigint;
  claimCount: bigint;
  queueHead: bigint;
  supply: bigint;
  exited: bigint;
  reserve: bigint;
  active: string;
  era: bigint;
  bonds: bigint[];
  minBond: bigint;
  hatchPool: bigint;
  headState: Hex;
  fast: bigint;
  slow: bigint;
  watchtowers: Watchtower[];
}

const minutes = (s: number) => (s < 90 ? `${Math.max(1, s)} s` : `${Math.ceil(s / 60)} min`);

export const span = (s: bigint) => (s % 3600n === 0n ? `${s / 3600n} hour${s === 3600n ? "" : "s"}` : `${s / 60n} minutes`);

/** Why the newest batch is not final yet, and when it will be. */
async function pending(newest: bigint, attested: bigint, now: number, blockedFrom: bigint, fast: bigint, slow: bigint): Promise<string> {
  if (newest >= blockedFrom) return `Batches from ${blockedFrom} on wait for their data to be revealed`;
  const b = await rollup.read.getBatch([newest]);
  if (newest < attested) return `Batch ${newest}, vouched for by ${who(b.attester)}, is final in ${minutes(Number(b.submittedAt + fast) - now)}`;
  return `Nobody has vouched for batch ${newest} yet: final in ${minutes(Number(b.submittedAt + slow) - now)} unless someone does`;
}

export async function readBoard(): Promise<Board> {
  const [escrow, active, era, budget, frozenUntil, batchCount, attested, inboxLength, inboxEnd, claimCount, queueHead, headState, blockedFrom, hatchOpen, fast, slow, block] =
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
      rollup.read.challengePeriod(),
      rollup.read.slowPeriod(),
      client.getBlock(),
    ]);
  const [available, capacity, refillPerHour] = budget;
  const now = Number(block.timestamp);
  const [head, bonds, minBond, hatchPool, room, reserve, latestFinal, watchtowers] = await Promise.all([
    batchCount > 0n ? rollup.read.getBatch([batchCount - 1n]) : null,
    Promise.all(config.operators.map((o) => ops.read.bondOf([o]))),
    ops.read.minBond(),
    ops.read.hatchPool(),
    ops.read.depositRoom(),
    rollup.read.reserve(),
    latestFinalBatch(batchCount),
    Promise.all(
      config.watchtowerApis.map(async (url): Promise<Watchtower> => {
        try {
          return { url, ...(await api<{ verified: string; state: Hex }>(url, "/status")) };
        } catch {
          return { url };
        }
      }),
    ),
  ]);
  return {
    block: block.number,
    now,
    escrow,
    room,
    available,
    capacity,
    refillPerHour,
    frozenUntil: Number(frozenUntil),
    hatchOpen,
    batchCount,
    attested,
    latestFinal,
    pending: latestFinal < batchCount - 1n ? await pending(batchCount - 1n, attested, now, blockedFrom, fast, slow) : "",
    inboxLength,
    inboxEnd,
    claimCount,
    queueHead,
    supply: head?.supply ?? 0n,
    exited: head?.exited ?? 0n,
    reserve,
    active: active.toLowerCase(),
    era,
    bonds,
    minBond,
    hatchPool,
    headState,
    fast,
    slow,
    watchtowers,
  };
}

const ICON = {
  good: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.8"/></svg>`,
  warning: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/></svg>`,
  critical: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.5"/></svg>`,
};

const status = (tone: keyof typeof ICON, label: string) => `<span class="status ${tone}">${ICON[tone]}${esc(label)}</span>`;

/** A meter for a share of a limit: the fill turns warning, then critical, as it nears the limit. */
function meter(part: bigint, whole: bigint, severity = false) {
  const pct = whole === 0n ? 0 : Math.min(100, Number((part * 1000n) / whole) / 10);
  const tone = severity && pct >= 95 ? "critical" : severity && pct >= 80 ? "warning" : "";
  return `<div class="meter ${tone}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>`;
}

const agreeing = (b: Board) => b.watchtowers.filter((w) => w.state === b.headState).length;

export function renderOverview(el: HTMLElement, b: Board) {
  const frozen = b.frozenUntil > b.now;
  const payouts = b.hatchOpen
    ? status("critical", "Hatch open")
    : frozen
      ? status("critical", "Frozen")
      : status("good", "Open");
  const payoutsNote = b.hatchOpen
    ? "The rollup is closed; every balance leaves through the budget"
    : frozen
      ? `A watcher's signed alarm holds every payout until ${utc(b.frozenUntil)}`
      : "No watcher alarm in force";
  const capped = !b.hatchOpen && b.room !== maxUint256;
  const waiting = b.inboxLength - b.inboxEnd;
  const agree = agreeing(b);
  const sequencerBond = b.bonds[Math.max(0, config.operators.indexOf(b.active as `0x${string}`))] ?? 0n;

  el.innerHTML = `
    <div class="tile wide">
      <span class="label">Held in escrow</span>
      <span class="hero">${esc(qor(b.escrow))}</span>
      ${
        capped
          ? `${meter(b.escrow, b.escrow + b.room, true)}
             <div class="meter-legend"><span>Deposits</span><span>${esc(qor(b.room))} more before the operators must bond more</span></div>`
          : `<span class="sub">QOR the bridge holds for the rollup</span>`
      }
    </div>
    <div class="tile">
      <span class="label">Can leave right now</span>
      <span class="value">${esc(qor(b.available))}</span>
      ${meter(b.available, b.capacity)}
      <span class="sub">of ${esc(qor(b.capacity))}, refilling ${esc(qor(b.refillPerHour))} an hour</span>
    </div>
    <div class="tile ${frozen || b.hatchOpen ? "alert" : ""}">
      <span class="label">Payouts</span>
      <span class="value">${payouts}</span>
      <span class="sub">${esc(payoutsNote)}</span>
    </div>
    <div class="tile">
      <span class="label">Batches</span>
      <span class="value">${b.batchCount} <small>${b.attested} vouched for</small></span>
      <span class="sub">Latest final: ${b.latestFinal >= 0n ? `batch ${b.latestFinal}` : "none yet"}${b.pending ? `. ${esc(b.pending)}` : ""}</span>
    </div>
    <div class="tile">
      <span class="label">Books</span>
      <span class="value">${status("good", "Balanced")}</span>
      <span class="sub">${esc(qor(b.supply))} in accounts + ${esc(qor(b.exited))} sent out = ${esc(qor(b.supply + b.exited))} deposited. The contract refuses a batch whose books do not balance</span>
    </div>
    <div class="tile">
      <span class="label">Inbox</span>
      <span class="value">${b.inboxEnd} <small>of ${b.inboxLength} taken</small></span>
      <span class="sub">${waiting > 0n ? `${waiting} waiting. ` : ""}Deposits and forced transactions; a batch may not leave one waiting long</span>
    </div>
    <div class="tile">
      <span class="label">Payout queue</span>
      <span class="value">${b.queueHead} <small>of ${b.claimCount} paid or voided</small></span>
      <span class="sub">Paid in order, from a batch a second bonded operator vouched for${b.reserve > 0n ? `. ${esc(qor(b.reserve))} of slashed bonds held to repair a convicted batch` : ""}</span>
    </div>
    <div class="tile wide">
      <span class="label">Sequencer</span>
      <span class="value">${esc(cap(who(b.active)))} <small>${esc(qor(sequencerBond))} bonded${b.era > 0n ? `, after ${plural(b.era, "takeover")}` : ""}</small></span>
      <span class="sub">Signs every batch with ML-DSA-87. If it leaves a transaction waiting, a bonded watcher takes over and fines it. <a href="#/network">Operators and bonds</a></span>
    </div>
    <div class="tile wide">
      <span class="label">Watchtowers</span>
      <span class="value">${agree === b.watchtowers.length ? status("good", `${agree} of ${b.watchtowers.length} agree`) : status("warning", `${agree} of ${b.watchtowers.length} agree`)}</span>
      <div class="dots">${b.watchtowers.map((w) => `<i class="${w.state === undefined ? "offline" : w.state === b.headState ? "" : "differs"}"></i>`).join("")}</div>
      <span class="sub">Each opens every batch with its own ML-KEM key, replays it, and compares the state it reaches with the chain's</span>
    </div>`;
}

export function renderNetwork(el: HTMLElement, b: Board) {
  const roles = ["First sequencer", ...config.watchers.map((_, i) => `Watcher ${i + 1}, standby sequencer`)];
  const rows = config.operators
    .map((o, i) => {
      const bond = b.bonds[i]!;
      const state =
        o === b.active
          ? `<span class="pill ok">Sequencing</span>`
          : bond >= b.minBond
            ? `<span class="pill mute">Standing by</span>`
            : `<span class="pill warn">Below the minimum</span>`;
      return `<tr><td>${esc(roles[i])}<br><code>${esc(short(o))}</code></td><td class="num">${esc(qor(bond))}</td><td>${meter(bond, b.minBond)}</td><td>${state}</td></tr>`;
    })
    .join("");
  const towers = b.watchtowers
    .map((w, i) => {
      const pill =
        w.state === undefined
          ? `<span class="pill mute">Offline</span>`
          : w.state === b.headState
            ? `<span class="pill ok">Agrees</span>`
            : `<span class="pill bad">Differs</span>`;
      const detail = w.state === undefined ? `not reachable from this page` : `verified ${esc(w.verified)} batches, state <code>${esc(w.state.slice(0, 14))}…</code>`;
      return `<li>${pill}Watchtower ${i + 1}: ${detail}</li>`;
    })
    .join("");
  el.innerHTML = `
    <div class="card">
      <div class="card-head"><h2>Operators</h2><span class="muted">each needs ${esc(qor(b.minBond))} to sequence or vouch</span></div>
      <table class="table">
        <thead><tr><th>Operator</th><th>Bond</th><th>Against the minimum</th><th>Now</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="note">The minimum grows with the escrow. A bond is lost to a fraud proof against a batch its operator signed or vouched for, even after the batch is final, and pays the promises that operator breaks${b.era > 0n ? `. The sequencer has changed ${plural(b.era, "time")}` : ""}.</p>
    </div>
    <div class="grid-2">
      <div class="card">
        <h2>Watchtowers</h2>
        <ul class="facts">${towers}</ul>
      </div>
      <div class="card">
        <h2>Readers</h2>
        <ul class="facts">${config.readers.map((r, i) => `<li>Reader ${i + 1} <code>${esc(short(r))}</code></li>`).join("")}</ul>
        <p class="note">They read every batch and can demand the data of one they cannot open. They cannot freeze, vouch or move funds.</p>
      </div>
    </div>
    <div class="card">
      <h2>Contracts and clocks</h2>
      <dl class="kv">
        <dt>Rollup</dt><dd><code>${esc(config.rollup)}</code></dd>
        <dt>Operators</dt><dd><code>${esc(config.operatorsContract)}</code></dd>
        <dt>Promise court</dt><dd><code>${esc(config.promiseCourt)}</code></dd>
        <dt>Escape hatch</dt><dd><code>${esc(config.hatch)}</code>${b.hatchPool > 0n ? ` · ${esc(qor(b.hatchPool))} pays whoever queues hatch exits` : ""}</dd>
        <dt>Final after</dt><dd>${esc(span(b.fast))} with a vouch, ${esc(span(b.slow))} without</dd>
        <dt>Chain</dt><dd>Block ${b.block}, read from <code>${esc(config.evmRpc)}</code></dd>
      </dl>
    </div>`;
}

/** The landing page's live strip, and its signal: whether payouts flow, as of which block. */
export function renderLanding(strip: HTMLElement, signal: HTMLElement, b: Board) {
  const values = [qor(b.escrow), `${b.attested} of ${b.batchCount}`, `${agreeing(b)} of ${b.watchtowers.length}`, qor(b.capacity)];
  strip.querySelectorAll("b").forEach((el, i) => (el.textContent = values[i]!));
  const frozen = b.frozenUntil > b.now;
  signal.classList.toggle("alert", frozen || b.hatchOpen);
  signal.querySelector("#signal-state")!.textContent = b.hatchOpen ? "Hatch open" : frozen ? "Payouts frozen" : "Gate open · payouts flowing";
  signal.querySelector("#signal-block")!.textContent = `block ${b.block.toLocaleString("en")}`;
}

export function renderLive(el: HTMLElement, b: Board) {
  el.classList.add("on");
  el.querySelector("span")!.textContent = `Live · block ${b.block} · ${agreeing(b)}/${b.watchtowers.length} watchtowers agree`;
}
