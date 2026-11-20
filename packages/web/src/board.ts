import type { Hex } from "@exitgov/core";
import { api, client, config, rollup } from "./config.js";
import { esc, qor, utc } from "./format.js";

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

async function pendingNote(newest: bigint, period: bigint, now: number, blockedFrom: bigint): Promise<string> {
  if (newest >= blockedFrom) return `batches from ${blockedFrom} on wait for their data to be revealed`;
  const left = Number((await rollup.read.getBatch([newest])).submittedAt + period) - now;
  return `batch ${newest} can be challenged for ${Math.max(1, Math.ceil(left / 60))} more min`;
}

export async function renderBoard(el: HTMLElement): Promise<BoardState> {
  const [escrow, bond, budget, frozenUntil, batchCount, depositCount, claimCount, queueHead, headRoot, period, blockedFrom, block] =
    await Promise.all([
      rollup.read.escrow(),
      rollup.read.bond(),
      rollup.read.budgetNow(),
      rollup.read.frozenUntil(),
      rollup.read.batchCount(),
      rollup.read.depositCount(),
      rollup.read.claimCount(),
      rollup.read.queueHead(),
      rollup.read.headRoot(),
      rollup.read.challengePeriod(),
      rollup.read.blockedFrom(),
      client.getBlock(),
    ]);
  const [available, capacity, refillPerHour] = budget;
  const now = Number(block.timestamp);
  const frozen = Number(frozenUntil) > now;
  const latestFinal = await latestFinalBatch(batchCount);
  const note = latestFinal < batchCount - 1n ? await pendingNote(batchCount - 1n, period, now, blockedFrom) : "";

  const watchers = await Promise.all(
    config.watchtowerApis.map(async (url, i) => {
      try {
        const s = await api<{ verified: string; root: Hex }>(url, "/status");
        const agrees = s.root === headRoot;
        return `<li><span class="pill ${agrees ? "ok" : "bad"}">${agrees ? "agrees" : "differs"}</span> watchtower ${i + 1} verified ${esc(s.verified)} batches, root <code>${esc(s.root.slice(0, 14))}…</code></li>`;
      } catch {
        return `<li><span class="pill mute">offline</span> watchtower ${i + 1} is not reachable from this page (${esc(url)})</li>`;
      }
    }),
  );

  const pct = capacity === 0n ? 0 : Number((available * 1000n) / capacity) / 10;
  el.innerHTML = `
    <div class="stats">
      <div class="stat"><span>Escrow</span><b>${qor(escrow)}</b><small>QOR the bridge holds for the rollup</small></div>
      <div class="stat"><span>Sequencer bond</span><b>${qor(bond)}</b><small>lost to whoever proves a batch wrong</small></div>
      <div class="stat"><span>Can leave right now</span><b>${qor(available)}</b>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <small>of ${qor(capacity)} at most, refilling ${qor(refillPerHour)} an hour</small></div>
      <div class="stat ${frozen ? "alert" : ""}"><span>Payouts</span><b>${frozen ? "Frozen" : "Open"}</b>
        <small>${frozen ? `by a watcher's signed alarm, until ${utc(Number(frozenUntil))}` : "no watcher alarm in force"}</small></div>
    </div>
    <ul class="facts">
      <li>${batchCount} live batches; latest final: ${latestFinal >= 0n ? `batch ${latestFinal}` : "none yet"}${note ? `; ${esc(note)}` : ""}</li>
      <li>${depositCount} deposits; ${claimCount} exit claims, ${queueHead} fully paid</li>
      <li>block ${block.number}, read just now from <code>${esc(config.evmRpc)}</code></li>
    </ul>
    <ul class="facts">${watchers.join("")}</ul>`;
  return { batchCount, latestFinal, queueHead, refillPerHour };
}
