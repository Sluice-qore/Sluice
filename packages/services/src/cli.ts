#!/usr/bin/env -S npx tsx
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { bytesToHex, formatEther, hexToString, isAddress, keccak256 } from "viem";
import {
  alarmText,
  attestText,
  buildReceipt,
  exitText,
  readReceipt,
  receiptJson,
  resumeText,
  signinText,
  signText,
  stateDigest,
  transferText,
  verifyReceipt,
} from "@exitgov/core";
import type { AccountProof, Address, Opening } from "@exitgov/core";
import { deployAdjudicator, deployGovernor, publicClient, read, write } from "./chain.js";
import type { GovernorConfig } from "./chain.js";
import { DEPLOYMENT, deploymentFile, diana, loadDeployment } from "./config.js";
import type { Deployment } from "./config.js";
import { lyingBatch } from "./drill.js";
import { createKey, keyNames, loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { balanceUqor, bankSend, kemRegistered, openWindow, pqcStatus, registerKemKey, registerPqcKey, windowLive } from "./native.js";
import { runSequencer } from "./sequencer.js";
import { runWatchtower } from "./watchtower.js";

const QOR = 1_000_000n; // uqor
const WEI = 10n ** 18n;

const fmt = (uqor: bigint) => `${uqor / QOR}.${(uqor % QOR).toString().padStart(6, "0")} QOR`;
const toWei = (qor: string) => BigInt(Math.round(Number(qor) * 1e6)) * 10n ** 12n;

/** SPEC section 18. The drill deployment runs every clock in minutes. */
const PARAMS = {
  main: {
    challengePeriod: 3600n,
    slowPeriod: 86400n,
    revealWindow: 1800n,
    freezeDuration: 21600n,
    inclusionDelay: 600n,
    hatchDelay: 7200n,
    budgetFloor: 10n * WEI,
    minBond: 5n * WEI,
    minDeposit: WEI,
    minExit: WEI / 10n,
  },
  drill: {
    challengePeriod: 300n,
    slowPeriod: 900n,
    revealWindow: 300n,
    freezeDuration: 600n,
    inclusionDelay: 120n,
    hatchDelay: 600n,
    budgetFloor: 5n * WEI,
    minBond: WEI,
    minDeposit: WEI / 10n,
    minExit: WEI / 100n,
  },
};

const usage = `exitgov <command>          (DEPLOYMENT=${DEPLOYMENT}; set it to pick deployments/<name>.json)

  keys new <name>...              create accounts (mnemonics stay in .keys/)
  keys list                       list accounts and their addresses
  status [name...]                balance, ML-DSA-87 key, KEM key and EVM window
  setup <name> [--kem]            register the ML-DSA-87 key (and the ML-KEM key with --kem)
  window <name> <max QOR>         open an EVM window (17,280 blocks), for any target
  fund <from> <to> <QOR>          send QOR between accounts
  deploy [--drill]                deploy from the sequencer: main, or the drill deployment's short clocks
  info                            the deployed rollup: keys, escrow, budget, books, batches, queue

  sequencer [port]                run the sequencer (default :8787)
  watchtower <name> [port]        run a watchtower (default :8788)
  deposit <name> <QOR>            deposit into the rollup
  transfer <from> <to> <QOR>      sign a transfer and send it to the sequencer
  exit <name> <to> <QOR>          sign an exit to any address and send it to the sequencer
  force <name> <to> <QOR>         sign an exit and have a watchtower queue it on chain
  attest <signer> <batch>         vouch for a batch (a watcher or the auditor)
  claim <batch> <index>           queue a final payout (the watchtowers do this themselves)
  process [steps]                 pay queued claims from the budget
  bond <QOR>                      top up the sequencer's bond
  alarm <watcher> <batch> <reason 1|2|3>   freeze payouts with a signed alarm
  resume                          lift the freeze with both watchers' signatures
  hatch                           open the escape hatch, once it is due
  hatch-exit <name>               queue an account's hatch exit (proof from a watchtower)
  refund <inbox index>            queue the refund of a deposit no batch consumed
  drill mint <from> <to> <QOR>    the real sequencer key signs a transfer batch that also credits it 3 QOR
  drill redirect <from> <to> <QOR>  the real sequencer key signs an exit whose payout goes to itself
  drill books <from> <to> <QOR>   the mint, with totals that do not balance: the contract refuses it unsent
  receipt <name> <batch> <file>   write an account receipt (balance and nonce in a batch)
  payout-receipt <batch> <index> <file>  write a payout receipt
  verify <file>                   check a receipt against the chain

  Names stand for our accounts; <to> may also be a 0x address.
  SEQUENCER and WATCHTOWER set the service URLs (default http://localhost:8787 and :8788).`;

async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case "keys": {
      if (args[0] === "new") {
        for (const name of args.slice(1)) {
          createKey(name);
          const a = await loadActor(name);
          console.log(`${name.padEnd(12)} ${a.cosmos}  ${a.evm}`);
        }
        return;
      }
      for (const name of keyNames()) {
        const a = await loadActor(name);
        console.log(`${name.padEnd(12)} ${a.cosmos}  ${a.evm}`);
      }
      return;
    }
    case "status": {
      for (const name of args.length ? args : keyNames()) {
        const a = await loadActor(name);
        const [bal, pqc, kem] = await Promise.all([balanceUqor(a), pqcStatus(a), kemRegistered(a)]);
        const win = pqc.registered ? await windowLive(a).catch(() => false) : false;
        const key = !pqc.registered ? "no key" : !pqc.matches ? "OTHER KEY" : pqc.proven ? "key+PoP" : "key, no PoP";
        console.log(`${name.padEnd(12)} ${fmt(bal).padStart(18)}  ${key.padEnd(11)} kem:${kem ? "yes" : "no "} window:${win ? "open" : "none"}`);
      }
      return;
    }
    case "setup": {
      const a = await loadActor(need(args[0], "name"));
      const pqc = await pqcStatus(a);
      if (pqc.registered && !pqc.matches) throw new Error(`${a.name} has a different key registered`);
      if (!pqc.registered) console.log(`ML-DSA-87 key registered: ${await registerPqcKey(a)}`);
      else console.log("ML-DSA-87 key already registered");
      if (args.includes("--kem")) {
        if (await kemRegistered(a)) console.log("ML-KEM key already published");
        else console.log(`ML-KEM key published: ${await registerKemKey(a)}`);
      }
      return;
    }
    case "window": {
      const a = await loadActor(need(args[0], "name"));
      console.log(`window opened: ${await openWindow(a, BigInt(need(args[1], "max QOR")) * QOR)}`);
      return;
    }
    case "fund": {
      const from = await loadActor(need(args[0], "from"));
      const to = await loadActor(need(args[1], "to"));
      const amount = BigInt(Math.round(Number(need(args[2], "QOR")) * 1e6));
      console.log(`sent ${fmt(amount)}: ${await bankSend(from, to.cosmos, amount)}`);
      return;
    }
    case "deploy": {
      const p = args.includes("--drill") ? PARAMS.drill : PARAMS.main;
      const [seq, w1, w2, auditor] = await Promise.all(["sequencer", "watcher-1", "watcher-2", "auditor"].map(loadActor));
      const watchers = [w1!.evm, w2!.evm].sort();
      const adjudicator = await deployAdjudicator(seq!);
      console.log(`Adjudicator ${adjudicator.address} in block ${adjudicator.block}: ${adjudicator.hash}`);
      const config: GovernorConfig = {
        chainId: diana.chainId,
        sequencer: seq!.evm,
        watchers,
        auditor: auditor!.evm,
        adjudicator: adjudicator.address,
        resumeQuorum: 2,
        ...p,
        burstBps: 200,
        refillBpsPerHour: 2000,
        maxTxsPerBatch: 16,
      };
      const g = await deployGovernor(seq!, config, p.minBond);
      const record: Deployment = {
        network: diana.chainId,
        version: 2,
        rollup: g.address,
        adjudicator: adjudicator.address,
        deployTx: g.hash,
        deployBlock: g.block,
        sequencer: seq!.evm,
        watchers,
        auditor: auditor!.evm,
      };
      mkdirSync(dirname(deploymentFile()), { recursive: true });
      writeFileSync(deploymentFile(), JSON.stringify(record, null, 2) + "\n");
      console.log(`ExitGovernor ${g.address} in block ${g.block}: ${g.hash}\nwrote ${deploymentFile()}`);
      return;
    }
    case "info": {
      const d = loadDeployment();
      console.log(`${DEPLOYMENT}: rollup ${d.rollup} (adjudicator ${d.adjudicator}) on ${d.network}`);
      console.log(`signing prefix: ${hexToString((await read(d.rollup, "signingPrefix")) as `0x${string}`)}`);
      for (const name of ["sequencer", "watcher-1", "watcher-2", "auditor"]) {
        const a = await loadActor(name);
        const bound = await read(d.rollup, "keyHash", [a.evm]);
        console.log(`${name.padEnd(10)} bound key ${bound === keccak256(bytesToHex(a.pq.publicKey)) ? "matches" : "DIFFERS FROM"} our ML-DSA-87 key`);
      }
      const [bond, escrow, batches, attested, inbox, inboxEnd, claims, head, frozenUntil, budget, totals, hatchOpen] = await Promise.all([
        read(d.rollup, "bond"),
        read(d.rollup, "escrow"),
        read(d.rollup, "batchCount"),
        read(d.rollup, "attestedCount"),
        read(d.rollup, "inboxLength"),
        read(d.rollup, "headInboxEnd"),
        read(d.rollup, "claimCount"),
        read(d.rollup, "queueHead"),
        read(d.rollup, "frozenUntil"),
        read(d.rollup, "budgetNow"),
        read(d.rollup, "headTotals"),
        read(d.rollup, "hatchOpen"),
      ]);
      const [available, capacity, perHour] = budget as readonly [bigint, bigint, bigint];
      const [supply, exited] = totals as readonly [bigint, bigint];
      const frozen = Number(frozenUntil) * 1000 > Date.now();
      console.log(`bond ${formatEther(bond as bigint)} QOR, escrow ${formatEther(escrow as bigint)} QOR`);
      console.log(`books: ${formatEther(supply)} QOR in accounts + ${formatEther(exited)} QOR sent out = ${formatEther(supply + exited)} QOR deposited`);
      console.log(`budget ${formatEther(available)} of ${formatEther(capacity)} QOR, refill ${formatEther(perHour)} QOR an hour${frozen ? `, FROZEN until ${new Date(Number(frozenUntil) * 1000).toISOString()}` : ""}`);
      console.log(`batches ${batches} (${attested} attested), inbox ${inboxEnd} of ${inbox} consumed, claims ${claims} (next to pay: ${head})${hatchOpen ? ", HATCH OPEN" : ""}`);
      return;
    }
    case "sequencer":
      return runSequencer(Number(args[0] ?? 8787), 10_000);
    case "watchtower":
      return runWatchtower(need(args[0], "name"), Number(args[1] ?? 8788), 3_000);
    case "deposit": {
      const a = await loadActor(need(args[0], "name"));
      const r = await write(a, loadDeployment().rollup, "deposit", [], toWei(need(args[1], "QOR")));
      console.log(`deposited: ${r.transactionHash}`);
      return;
    }
    case "transfer":
    case "exit":
    case "force": {
      const d = loadDeployment();
      const from = await loadActor(need(args[0], "name"));
      const to = await address(need(args[1], "to"));
      const amount = toWei(need(args[2], "QOR"));
      // A forced exit is for when the sequencer is the problem, so its nonce comes from a watchtower's verified copy.
      const base = cmd === "force" ? WATCHTOWER : SEQUENCER;
      const token = await signIn(base, d, from);
      const account = await api(base, `/account/${from.evm}`, undefined, token);
      const nonce = BigInt(cmd === "force" ? account.account.nonce : account.pending.nonce);
      const text = (cmd === "transfer" ? transferText : exitText)(d.rollup, from.evm, to, amount, nonce);
      const signature = signText(from.pq, diana.chainId, text);
      const body = { account: from.evm, from: from.evm, to, amount: amount.toString(), nonce: nonce.toString(), signature };
      if (cmd === "force") {
        const res = await api(WATCHTOWER, "/force", body);
        console.log(`forced on chain as inbox entry ${res.inboxIndex}: ${res.tx}\n${text}`);
      } else {
        const res = await api(SEQUENCER, "/tx", { ...body, kind: cmd });
        console.log(`signed and queued (position ${res.position}):\n${text}`);
      }
      return;
    }
    case "attest": {
      const d = loadDeployment();
      const signer = await loadActor(need(args[0], "signer"));
      const b = BigInt(need(args[1], "batch"));
      const bt = (await read(d.rollup, "getBatch", [b])) as { postState: `0x${string}`; dataHash: `0x${string}` };
      const sig = signText(signer.pq, diana.chainId, attestText(d.rollup, signer.evm, b, bt.postState, bt.dataHash));
      const r = await write(signer, d.rollup, "attest", [b, signer.evm, bytesToHex(signer.pq.publicKey), sig]);
      console.log(`${signer.name} attested batch ${b}: ${r.transactionHash}`);
      return;
    }
    case "claim": {
      const d = loadDeployment();
      const res = (await api(WATCHTOWER, `/payout?batch=${need(args[0], "batch")}&index=${need(args[1], "index")}`)) as { batch: string; opening: Opening };
      const r = await write(await loadActor("sequencer"), d.rollup, "claimPayout", [BigInt(res.batch), revive(res.opening)]);
      console.log(`claimed: ${r.transactionHash}`);
      return;
    }
    case "process": {
      const r = await write(await loadActor("sequencer"), loadDeployment().rollup, "processQueue", [BigInt(args[0] ?? 10)]);
      console.log(`processed: ${r.transactionHash}`);
      return;
    }
    case "bond": {
      const r = await write(await loadActor("sequencer"), loadDeployment().rollup, "postBond", [], toWei(need(args[0], "QOR")));
      console.log(`bond posted: ${r.transactionHash}`);
      return;
    }
    case "alarm": {
      const d = loadDeployment();
      const w = await loadActor(need(args[0], "watcher"));
      const b = BigInt(need(args[1], "batch"));
      const reason = Number(need(args[2], "reason"));
      const seq = (await read(d.rollup, "alarmSeq", [w.evm])) as bigint;
      const sig = signText(w.pq, diana.chainId, alarmText(d.rollup, w.evm, b, reason, seq));
      const r = await write(w, d.rollup, "raiseAlarm", [w.evm, b, reason, seq, bytesToHex(w.pq.publicKey), sig]);
      console.log(`alarm raised: ${r.transactionHash}`);
      return;
    }
    case "resume": {
      const d = loadDeployment();
      const ws = (await Promise.all(["watcher-1", "watcher-2"].map(loadActor))).sort((x, y) => (x.evm < y.evm ? -1 : 1));
      const count = (await read(d.rollup, "freezeCount")) as bigint;
      const sigs = ws.map((w) => signText(w.pq, diana.chainId, resumeText(d.rollup, w.evm, count)));
      const r = await write(ws[0]!, d.rollup, "resume", [ws.map((w) => w.evm), ws.map((w) => bytesToHex(w.pq.publicKey)), sigs]);
      console.log(`resumed by both watchers: ${r.transactionHash}`);
      return;
    }
    case "hatch": {
      const r = await write(await loadActor("watcher-1"), loadDeployment().rollup, "openHatch", []);
      console.log(`escape hatch opened: ${r.transactionHash}`);
      return;
    }
    case "hatch-exit": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "name"));
      const token = await signIn(WATCHTOWER, d, a);
      const { proof } = (await api(WATCHTOWER, `/proof/${a.evm}`, undefined, token)) as { proof: AccountProof };
      const p = revive(proof);
      const r = await write(a, d.rollup, "hatchExit", [a.evm, p.balance, p.nonce, p.siblings]);
      console.log(`hatch exit of ${formatEther(p.balance)} QOR queued: ${r.transactionHash}`);
      return;
    }
    case "refund": {
      const r = await write(await loadActor("watcher-1"), loadDeployment().rollup, "refundDeposit", [BigInt(need(args[0], "inbox index"))]);
      console.log(`refund queued: ${r.transactionHash}`);
      return;
    }
    case "drill": {
      const d = loadDeployment();
      const kind = need(args[0], "mint|redirect|books");
      if (kind !== "mint" && kind !== "redirect" && kind !== "books") throw new Error(`no drill named ${kind}\n\n${usage}`);
      const [seq, from] = await Promise.all([loadActor("sequencer"), loadActor(need(args[1], "from"))]);
      const res = await lyingBatch(d, seq, from, kind, await address(need(args[2], "to")), toWei(need(args[3], "QOR")));
      console.log(`lying batch ${res.index} submitted in block ${res.receipt.blockNumber}: ${res.receipt.transactionHash}`);
      if (kind === "mint") console.log(`honest state ${stateDigest(res.honest.post)}\nclaimed state ${stateDigest(res.lie.post)} (credits the sequencer 3 QOR; the totals still balance)`);
      else console.log(`the exit names ${res.honest.payTo}; the batch pays ${res.lie.payTo}`);
      return;
    }
    case "receipt": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "name"));
      const b = BigInt(need(args[1], "batch"));
      const token = await signIn(WATCHTOWER, d, a);
      const { proof } = (await api(WATCHTOWER, `/proof/${a.evm}?batch=${b}`, undefined, token)) as { proof: AccountProof };
      const r = await buildReceipt(publicClient, { rollup: d.rollup, chainId: diana.chainId, deployBlock: BigInt(d.deployBlock), batch: b, account: revive(proof) });
      writeFileSync(need(args[2], "file"), receiptJson(r) + "\n");
      console.log(`account receipt for ${a.evm} at batch ${b} written to ${args[2]}`);
      return;
    }
    case "payout-receipt": {
      const d = loadDeployment();
      const res = (await api(WATCHTOWER, `/payout?batch=${need(args[0], "batch")}&index=${need(args[1], "index")}`)) as { batch: string; opening: Opening };
      const r = await buildReceipt(publicClient, { rollup: d.rollup, chainId: diana.chainId, deployBlock: BigInt(d.deployBlock), batch: BigInt(res.batch), payout: revive(res.opening) });
      writeFileSync(need(args[2], "file"), receiptJson(r) + "\n");
      console.log(`payout receipt for batch ${res.batch}, transition ${res.opening.index}, written to ${args[2]}`);
      return;
    }
    case "verify": {
      const r = readReceipt(readFileSync(need(args[0], "file"), "utf8"));
      const checks = await verifyReceipt(publicClient, r);
      for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}  (${c.detail})`);
      if (checks.some((c) => !c.ok)) process.exitCode = 1;
      return;
    }
    default:
      console.log(usage);
  }
}

const SEQUENCER = process.env.SEQUENCER ?? "http://localhost:8787";
const WATCHTOWER = process.env.WATCHTOWER ?? "http://localhost:8788";

/** One of our account names, or a 0x address. */
async function address(nameOrAddress: string): Promise<Address> {
  if (isAddress(nameOrAddress)) return nameOrAddress.toLowerCase() as Address;
  return (await loadActor(nameOrAddress)).evm;
}

/** Signs in to a service as the account, for an hour (SPEC section 17). */
async function signIn(base: string, d: Deployment, a: Actor): Promise<string> {
  const expires = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const signature = signText(a.pq, diana.chainId, signinText(d.rollup, a.evm, expires));
  const res = await api(base, "/session", { account: a.evm, expires: expires.toString(), signature });
  return res.token;
}

async function api(base: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  const out = await res.json();
  if (!res.ok) throw new Error(`${base}${path}: ${out.error ?? res.status}`);
  return out;
}

/** The services send bigints as decimal strings; turn a proof's or opening's numbers back into bigints. */
function revive<T>(v: T): T {
  return JSON.parse(JSON.stringify(v), (k, x) =>
    typeof x === "string" && /^\d+$/.test(x) && ["balance", "nonce", "payAmount"].includes(k) ? BigInt(x) : x,
  ) as T;
}

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing <${what}>\n\n${usage}`);
  return v;
}

main(process.argv.slice(2)).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
