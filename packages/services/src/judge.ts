// One command for a reviewer, with no keys: runs the test suites, then reads the live chain to check
// the version 7 and version 6 deployments, the receipts in evidence/, and every transaction EVIDENCE.md cites.
// Ends in PASS or FAIL. Usage: pnpm judge [--no-tests]
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEventLogs } from "viem";
import type { Hex } from "viem";
import { exitGovernorAbi, getLogsChunked, hatchAbi, operatorsAbi, readReceipt, verifyReceipt } from "@exitgov/core";
import type { Address } from "@exitgov/core";
import { publicClient } from "./chain.js";
import { diana, ROOT } from "./config.js";
import type { Deployment } from "./config.js";

interface Result {
  ok: boolean;
  name: string;
  detail: string;
}

const results: Result[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ ok, name, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const section = (title: string) => console.log(`\n${title}`);

const ZERO = `0x${"0".repeat(64)}`;
const read = <T>(rollup: Address, functionName: string, args: unknown[] = []) =>
  publicClient.readContract({ address: rollup, abi: exitGovernorAbi, functionName, args } as never) as Promise<T>;
const readOps = <T>(operators: Address, functionName: string, args: unknown[] = []) =>
  publicClient.readContract({ address: operators, abi: operatorsAbi, functionName, args } as never) as Promise<T>;

function tests() {
  section("Tests");
  const fuzz = spawnSync("pnpm", ["--filter", "@exitgov/core", "fuzz"], { cwd: ROOT, encoding: "utf8" });
  const cases = /(\d+) calls/.exec(fuzz.stdout);
  check("random batches and lies written for the differential test", fuzz.status === 0 && cases !== null, cases ? `${cases[1]} Adjudicator calls` : fuzz.stderr.slice(-200));
  const forge = spawnSync("forge", ["test"], { cwd: resolve(ROOT, "contracts"), encoding: "utf8", env: { ...process.env, FOUNDRY_DISABLE_NIGHTLY_WARNING: "1" } });
  if (forge.error) check("contract tests", false, "Foundry's forge is not installed: https://getfoundry.sh");
  else {
    const m = /(\d+) tests passed, (\d+) failed/.exec(forge.stdout);
    check("contract tests (forge test)", forge.status === 0 && m?.[2] === "0", m ? `${m[1]} passed, ${m[2]} failed` : "no summary");
  }
  const core = spawnSync("pnpm", ["--filter", "@exitgov/core", "test"], { cwd: ROOT, encoding: "utf8" });
  const m = /Tests\s+(\d+) passed/.exec(core.stdout);
  check("library tests (vitest)", core.status === 0 && m !== null, m ? `${m[1]} passed` : "no summary");
}

async function deployment(name: string) {
  const d = JSON.parse(readFileSync(resolve(ROOT, "deployments", `${name}.json`), "utf8")) as Deployment;
  section(`Deployment ${name}: ${d.rollup}`);
  const code = await publicClient.getCode({ address: d.rollup });
  check("the contract is deployed", (code?.length ?? 0) > 2, `${((code?.length ?? 2) - 2) / 2} bytes of code`);
  const court = await read<Address>(d.rollup, "promiseCourt");
  check("its promise court is the one recorded", court.toLowerCase() === d.promiseCourt?.toLowerCase(), court);
  const ops = await read<Address>(d.rollup, "operators");
  check("its operators contract is the one recorded", ops.toLowerCase() === d.operators?.toLowerCase(), ops);
  if (d.hatch) {
    const [hatch, governor] = await Promise.all([
      read<Address>(d.rollup, "hatch"),
      publicClient.readContract({ address: d.hatch, abi: hatchAbi, functionName: "governor" }),
    ]);
    check("its hatch is the one recorded, and names this governor", hatch.toLowerCase() === d.hatch && governor.toLowerCase() === d.rollup, hatch);
  }

  const accounts = [d.sequencer, ...d.watchers, ...(d.readers ?? [])];
  const bound = await Promise.all(accounts.map((a) => read<Hex>(d.rollup, "keyHash", [a])));
  check("every operator's and every reader's ML-DSA-87 key is bound", bound.every((k) => k !== ZERO), `${bound.length} keys`);
  const readers = await Promise.all((d.readers ?? []).map((r) => read<boolean>(d.rollup, "isReader", [r])));
  check("the readers are the ones recorded", readers.length > 0 && readers.every(Boolean), `${readers.length} readers`);

  const [active, era, minBond, count, inboxEnd] = await Promise.all([
    readOps<Address>(ops, "sequencer"),
    readOps<bigint>(ops, "era"),
    readOps<bigint>(ops, "minBond"),
    read<bigint>(d.rollup, "batchCount"),
    read<bigint>(d.rollup, "headInboxEnd"),
  ]);
  const [bond, hatchOpen] = await Promise.all([readOps<bigint>(ops, "bondOf", [active]), read<boolean>(d.rollup, "hatchOpen")]);
  if (hatchOpen) check("the escape hatch is open, so no sequencer needs a bond", true, `the last was ${active}, era ${era}`);
  else check("the active sequencer is bonded", bond >= minBond, `${active}, era ${era}, bond ${bond} of at least ${minBond} wei`);

  let deposited = 0n;
  for (let i = 0n; i < inboxEnd; i++) {
    const [, kind, , , , , amount] = await read<readonly [Address, number, number, bigint, Address, bigint, bigint, Hex]>(d.rollup, "inbox", [i]);
    if (kind === 1) deposited += amount;
  }
  const head = count > 0n ? await read<{ supply: bigint; exited: bigint }>(d.rollup, "getBatch", [count - 1n]) : { supply: 0n, exited: 0n };
  check(
    "the books balance: in accounts + sent out = deposits the batches took",
    head.supply + head.exited === deposited,
    `${head.supply} + ${head.exited} = ${deposited} wei over ${count} batches`,
  );
  const signers = new Set<string>();
  for (let b = 0n; b < count; b++) signers.add((await read<{ signer: Address }>(d.rollup, "getBatch", [b])).signer.toLowerCase());
  const operators = new Set([d.sequencer, ...d.watchers].map((a) => a.toLowerCase()));
  check("every live batch was signed by an operator", [...signers].every((s) => operators.has(s)), `signers: ${[...signers].join(", ") || "none yet"}`);
  return d;
}

async function history(d: Deployment) {
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  const [rollupLogs, hatchLogs] = await Promise.all([
    getLogsChunked(publicClient, d.rollup, BigInt(d.deployBlock), head),
    getLogsChunked(publicClient, d.hatch!, BigInt(d.deployBlock), head),
  ]);
  return {
    submitted: parseEventLogs({ abi: exitGovernorAbi, logs: rollupLogs, eventName: "BatchSubmitted" }),
    convicted: parseEventLogs({ abi: exitGovernorAbi, logs: rollupLogs, eventName: "BatchConvicted" }),
    voided: parseEventLogs({ abi: exitGovernorAbi, logs: rollupLogs, eventName: "ClaimVoided" }),
    opened: parseEventLogs({ abi: hatchAbi, logs: hatchLogs, eventName: "HatchOpened" }),
    exits: parseEventLogs({ abi: hatchAbi, logs: hatchLogs, eventName: "HatchExitQueued" }),
  };
}

/** What version 7 adds (SPEC sections 11, 15): only a vouched batch is settled, and the hatch state is always one. */
async function vouchedOnly(alone: Deployment, colluders: Deployment) {
  section("What the version 7 drill deployments' histories show");
  const a = await history(alone);
  const first = a.opened[0];
  const signed = first ? a.submitted.filter((e) => e.blockNumber < first.blockNumber).reduce((n, e) => (e.args.index + 1n > n ? e.args.index + 1n : n), 0n) : 0n;
  check(
    "a sequencer lying alone: the hatch opened at the newest vouched batch, and the batches nobody vouched for were dropped",
    first !== undefined && a.convicted.length === 0 && first.args.batches < signed,
    first ? `${signed} batches signed, hatch state batch ${first.args.batches - 1n}` : "the hatch has not opened",
  );
  const c = await history(colluders);
  const [opened, moved] = c.opened;
  check(
    "two operators colluding: a state lie was convicted after the hatch opened at it, and the hatch moved back",
    opened !== undefined && moved !== undefined && moved.args.batches < opened.args.batches,
    opened && moved ? `hatch state batch ${opened.args.batches - 1n}, then ${moved.args.batches - 1n}` : `${c.opened.length} hatch openings`,
  );
  const voided = new Set(c.voided.map((e) => e.args.claimId));
  const taken = c.exits.filter((e) => moved !== undefined && e.blockNumber < moved.blockNumber);
  check("a hatch exit taken from the lying state was voided", taken.length > 0 && taken.every((e) => voided.has(e.args.claimId)), `${taken.length} taken`);
}

/** What version 6 adds (SPEC sections 11, 13, 15): lies that went final, and the repairs. */
async function afterTheLie(d: Deployment) {
  section("What the version 6 drill deployment's history shows");
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  const [rollupLogs, hatchLogs] = await Promise.all([
    getLogsChunked(publicClient, d.rollup, BigInt(d.deployBlock), head),
    getLogsChunked(publicClient, d.hatch!, BigInt(d.deployBlock), head),
  ]);
  const events = parseEventLogs({ abi: exitGovernorAbi, logs: rollupLogs });
  const convictions = events.filter((e) => e.eventName === "BatchConvicted");
  check("a final payout lie was convicted, and the right payout queued in its place", events.some((e) => e.eventName === "PayoutCorrected"));
  check(
    "a final state lie was convicted, and the rollup closed at the batch before it",
    convictions.some((e) => e.args.reason !== 9) && parseEventLogs({ abi: hatchAbi, logs: hatchLogs }).some((e) => e.eventName === "HatchOpened"),
  );
}

async function drillHistory(d: Deployment) {
  section("What the version 5 drill deployment's history shows");
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  const [rollupLogs, opsLogs] = await Promise.all([
    getLogsChunked(publicClient, d.rollup, BigInt(d.deployBlock), head),
    getLogsChunked(publicClient, d.operators!, BigInt(d.deployBlock), head),
  ]);
  const events = parseEventLogs({ abi: exitGovernorAbi, logs: rollupLogs });
  const opsEvents = parseEventLogs({ abi: operatorsAbi, logs: opsLogs });
  const replaced = opsEvents.filter((e) => e.eventName === "SequencerReplaced");
  check("a silent sequencer was replaced, and paid its replacement a fine", replaced.some((e) => e.args.reason === 1 && e.args.fine > 0n));
  check("an unbonded sequencer was replaced", replaced.some((e) => e.args.reason === 2));
  check("a wrong batch was proven wrong and dropped", events.some((e) => e.eventName === "BatchRejected"));
  check("a final wrong batch was convicted", events.some((e) => e.eventName === "BatchConvicted"));
  check("a reader demanded data it could not open", events.some((e) => e.eventName === "DataDemanded"));
  check("the hatch opened, and the last sequencer's bond funded its rewards", opsEvents.some((e) => e.eventName === "HatchPoolFunded"));
  check("whoever queued a hatch exit was paid from that pool", opsEvents.some((e) => e.eventName === "HatchRewardPaid"));
  check("an operator withdrew its bond once nothing it signed or vouched for could cost it", opsEvents.some((e) => e.eventName === "BondWithdrawn"));
}

async function receipts(deployments: Deployment[]) {
  section("Receipts in evidence/, re-checked against the chain");
  const dir = resolve(ROOT, "evidence");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const r = readReceipt(readFileSync(resolve(dir, file), "utf8"));
    if (r.version !== "exitgov-receipt-v4") continue;
    if (!deployments.some((d) => d.rollup.toLowerCase() === r.rollup.toLowerCase())) continue;
    const checks = await verifyReceipt(publicClient, r);
    const failed = checks.filter((c) => !c.ok);
    check(`${file}: ${checks.length} checks`, failed.length === 0, failed.map((c) => c.name).join("; "));
  }
}

/**
 * The hashes in the last column of EVIDENCE.md's tables, where each row names its transactions. A
 * row that says a transaction reverted may cite a reverted one.
 */
function citedHashes(): { evm: Map<Hex, boolean>; native: string[] } {
  const evm = new Map<Hex, boolean>();
  const native = new Set<string>();
  for (const line of readFileSync(resolve(ROOT, "EVIDENCE.md"), "utf8").split("\n")) {
    if (!/^\| \d+ \|/.test(line)) continue;
    const cells = line.split(" | ");
    const last = cells[cells.length - 1]!;
    const mayRevert = /\breverted\b/.test(line);
    for (const m of last.matchAll(/`(0x[0-9a-f]{64})`/g)) evm.set(m[1] as Hex, mayRevert);
    for (const m of last.matchAll(/`([0-9A-F]{64})`/g)) native.add(m[1]!);
  }
  return { evm, native: [...native] };
}

async function inBatches<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

async function evidence() {
  section("Every transaction EVIDENCE.md cites");
  const { evm, native } = citedHashes();
  let expectedReverts = 0;
  const evmBad = (
    await inBatches([...evm], 8, async ([hash, mayRevert]) => {
      try {
        const r = await publicClient.getTransactionReceipt({ hash });
        if (r.status === "success") return null;
        if (mayRevert) {
          expectedReverts += 1;
          return null;
        }
        return `${hash} reverted`;
      } catch {
        return `${hash} not found`;
      }
    })
  ).filter((x): x is string => x !== null);
  check(
    `${evm.size} EVM transactions exist and did what their rows say`,
    evmBad.length === 0,
    [`${expectedReverts} reverted, as their rows say`, ...evmBad].join("; "),
  );
  const nativeBad = (
    await inBatches(native, 4, async (hash) => {
      const res = await fetch(`${diana.rest}/cosmos/tx/v1beta1/txs/${hash}`);
      if (!res.ok) return `${hash} not found`;
      const body = (await res.json()) as { tx_response?: { code?: number } };
      return body.tx_response?.code === 0 ? null : `${hash} failed with code ${body.tx_response?.code}`;
    })
  ).filter((x): x is string => x !== null);
  check(`${native.length} native transactions exist and succeeded`, nativeBad.length === 0, nativeBad.join("; "));
}

if (!process.argv.includes("--no-tests")) tests();
const main = await deployment("diana-v7");
const drill = await deployment("diana-v7-drill");
const alone = await deployment("diana-v7-alone");
const v6 = await deployment("diana-v6");
const v6drill = await deployment("diana-v6-drill");
const v5drill = await deployment("diana-v5-drill");
await vouchedOnly(alone, drill);
await afterTheLie(v6drill);
await drillHistory(v5drill);
await receipts([main, drill, alone, v6, v6drill]);
await evidence();

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
