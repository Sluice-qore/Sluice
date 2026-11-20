#!/usr/bin/env -S npx tsx
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bytesToHex, hexToString, keccak256 } from "viem";
import { deployAdjudicator, deployGovernor, publicClient, read, write } from "./chain.js";
import { diana, loadDeployment, ROOT } from "./config.js";
import type { Deployment } from "./config.js";
import { alarmText, buildReceipt, exitText, readReceipt, receiptJson, resumeText, signText, transferText, verifyReceipt } from "@exitgov/core";
import type { AccountProof } from "@exitgov/core";
import { lyingBatch } from "./drill.js";
import { createKey, keyNames, loadActor } from "./keys.js";
import { runSequencer } from "./sequencer.js";
import { runWatchtower } from "./watchtower.js";
import { balanceUqor, bankSend, kemRegistered, openWindow, pqcStatus, registerKemKey, registerPqcKey, windowLive } from "./native.js";

const QOR = 1_000_000n; // uqor
const WEI = 10n ** 18n;

const fmt = (uqor: bigint) => `${uqor / QOR}.${(uqor % QOR).toString().padStart(6, "0")} QOR`;
const fmtWei = (wei: bigint) => fmt(wei / 10n ** 12n);
const toWei = (qor: string) => BigInt(Math.round(Number(qor) * 1e6)) * 10n ** 12n;

const usage = `exitgov <command>

  keys new <name>...            create accounts (mnemonics stay in .keys/)
  keys list                     list accounts and their addresses
  status [name...]              balance, ML-DSA-87 key, KEM key and EVM window
  setup <name> [--kem]          register the ML-DSA-87 key (and the ML-KEM key with --kem)
  window <name> <max QOR>       open an EVM window (17,280 blocks)
  fund <from> <to> <QOR>        send QOR between accounts
  deploy                        deploy the contract from the sequencer, bonding 5 QOR
  deposit <name> <QOR>          deposit into the rollup
  info                          the deployed rollup: bound keys, escrow, budget, batches, queue

  sequencer [port]              run the sequencer (default :8787)
  watchtower <name> [port]      run a watchtower (default :8788)
  transfer <from> <to> <QOR>    sign a transfer and send it to the sequencer
  exit <name> <QOR>             sign an exit and send it to the sequencer
  claim <name>                  queue the account's exit, proven against the latest final batch
  process [steps]               pay queued exits from the budget
  bond <QOR>                    top up the sequencer's bond
  alarm <watcher> <batch> <reason 1|2|3>   freeze payouts with a signed alarm
  resume                        lift the freeze with both watchers' signatures
  drill <from> <to> <QOR>       staged attack: the real sequencer key signs a batch that mints 3 QOR
  receipt <name> <batch> <file> write a settlement receipt for an account (proof from the watchtower)
  verify <file>                 check a receipt: signature, bound key, batch live and final, state proof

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
      const [seq, w1, w2, auditor] = await Promise.all(["sequencer", "watcher-1", "watcher-2", "auditor"].map(loadActor));
      const watchers = [w1!.evm, w2!.evm].sort();
      const bond = 5n * WEI;
      const adjudicator = await deployAdjudicator(seq!);
      console.log(`Adjudicator ${adjudicator.address} in block ${adjudicator.block}: ${adjudicator.hash}`);
      const config = {
        chainId: diana.chainId,
        sequencer: seq!.evm,
        watchers,
        adjudicator: adjudicator.address,
        resumeQuorum: 2,
        challengePeriod: 3600n,
        revealWindow: 1800n,
        freezeDuration: 21600n,
        burstBps: 200,
        refillBpsPerHour: 2000,
        minBond: bond,
        minDeposit: WEI,
        maxTxsPerBatch: 16,
      };
      const d = await deployGovernor(seq!, config, bond);
      const record: Deployment = {
        network: diana.chainId,
        rollup: d.address,
        adjudicator: adjudicator.address,
        deployTx: d.hash,
        deployBlock: d.block,
        sequencer: seq!.evm,
        watchers,
        auditor: auditor!.evm,
      };
      mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
      writeFileSync(resolve(ROOT, "deployments/diana.json"), JSON.stringify(record, null, 2) + "\n");
      console.log(`ExitGovernor ${d.address} in block ${d.block}: ${d.hash}`);
      return;
    }
    case "info": {
      const d = loadDeployment();
      console.log(`rollup ${d.rollup} (adjudicator ${d.adjudicator}) on ${d.network}`);
      console.log(`signing prefix: ${hexToString((await read(d.rollup, "signingPrefix")) as `0x${string}`)}`);
      for (const name of ["sequencer", "watcher-1", "watcher-2"]) {
        const a = await loadActor(name);
        const bound = await read(d.rollup, "keyHash", [a.evm]);
        console.log(`${name.padEnd(10)} bound key ${bound === keccak256(bytesToHex(a.pq.publicKey)) ? "matches" : "DIFFERS FROM"} our ML-DSA-87 key`);
      }
      const [bond, escrow, batches, deposits, claims, head, frozenUntil, budget] = await Promise.all([
        read(d.rollup, "bond"),
        read(d.rollup, "escrow"),
        read(d.rollup, "batchCount"),
        read(d.rollup, "depositCount"),
        read(d.rollup, "claimCount"),
        read(d.rollup, "queueHead"),
        read(d.rollup, "frozenUntil"),
        read(d.rollup, "budgetNow"),
      ]);
      const [available, capacity, perHour] = budget as readonly [bigint, bigint, bigint];
      const frozen = Number(frozenUntil) * 1000 > Date.now();
      console.log(`bond ${fmtWei(bond as bigint)}, escrow ${fmtWei(escrow as bigint)}`);
      console.log(`budget ${fmtWei(available)} of ${fmtWei(capacity)}, refill ${fmtWei(perHour)} per hour${frozen ? `, FROZEN until ${new Date(Number(frozenUntil) * 1000).toISOString()}` : ""}`);
      console.log(`batches ${batches}, deposits ${deposits}, claims ${claims} (next to pay: ${head})`);
      return;
    }
    case "sequencer":
      return runSequencer(Number(args[0] ?? 8787), 10_000);
    case "watchtower":
      return runWatchtower(need(args[0], "name"), Number(args[1] ?? 8788), 3_000);
    case "transfer":
    case "exit": {
      const d = loadDeployment();
      const from = await loadActor(need(args[0], "name"));
      const to = cmd === "transfer" ? (await loadActor(need(args[1], "to"))).evm : undefined;
      const amount = toWei(need(args[cmd === "transfer" ? 2 : 1], "QOR"));
      const account = await api(SEQUENCER, `/account/${from.evm}`);
      const nonce = BigInt(account.pending.nonce);
      const text = to ? transferText(d.rollup, from.evm, to, amount, nonce) : exitText(d.rollup, from.evm, amount, nonce);
      const signature = signText(from.pq, diana.chainId, text);
      const res = await api(SEQUENCER, "/tx", { kind: cmd, from: from.evm, to, amount: amount.toString(), nonce: nonce.toString(), signature });
      console.log(`signed and queued (position ${res.position}):\n${text}`);
      return;
    }
    case "claim": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "name"));
      let b = ((await read(d.rollup, "batchCount")) as bigint) - 1n;
      while (b >= 0n && !(await read(d.rollup, "isFinal", [b]))) b--;
      if (b < 0n) throw new Error("no final batch yet");
      const { proof } = (await api(WATCHTOWER, `/proof/${a.evm}?batch=${b}`)) as { proof: AccountProof };
      const r = await write(a, d.rollup, "claimExit", [a.evm, b, BigInt(proof.balance), BigInt(proof.nonce), BigInt(proof.exitTotal), proof.siblings]);
      console.log(`claimed against batch ${b} (exit total ${fmtWei(BigInt(proof.exitTotal))}, proof from the watchtower): ${r.transactionHash}`);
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
    case "drill": {
      const d = loadDeployment();
      const [seq, from, to] = await Promise.all([loadActor("sequencer"), loadActor(need(args[0], "from")), loadActor(need(args[1], "to"))]);
      const res = await lyingBatch(d, seq, from, to.evm, toWei(need(args[2], "QOR")), 3n * WEI);
      console.log(`lying batch ${res.index} submitted in block ${res.receipt.blockNumber}: ${res.receipt.transactionHash}`);
      console.log(`honest post root ${res.honestRoot}\nclaimed post root ${res.claimedRoot} (credits the sequencer 3 QOR)`);
      return;
    }
    case "receipt": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "name"));
      const b = BigInt(need(args[1], "batch"));
      const { proof } = (await api(WATCHTOWER, `/proof/${a.evm}?batch=${b}`)) as { proof: AccountProof };
      const r = await buildReceipt(publicClient, { rollup: d.rollup, chainId: diana.chainId, deployBlock: BigInt(d.deployBlock), batch: b, proof });
      writeFileSync(need(args[2], "file"), receiptJson(r) + "\n");
      console.log(`receipt for ${a.evm} at batch ${b} written to ${args[2]}`);
      return;
    }
    case "verify": {
      const r = readReceipt(readFileSync(need(args[0], "file"), "utf8"));
      const checks = await verifyReceipt(publicClient, r);
      for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}  (${c.detail})`);
      if (checks.some((c) => !c.ok)) process.exitCode = 1;
      return;
    }
    case "deposit": {
      const a = await loadActor(need(args[0], "name"));
      const r = await write(a, loadDeployment().rollup, "deposit", [], toWei(need(args[1], "QOR")));
      console.log(`deposited: ${r.transactionHash}`);
      return;
    }
    default:
      console.log(usage);
  }
}

const SEQUENCER = process.env.SEQUENCER ?? "http://localhost:8787";
const WATCHTOWER = process.env.WATCHTOWER ?? "http://localhost:8788";

async function api(base: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const out = await res.json();
  if (!res.ok) throw new Error(`${base}${path}: ${out.error ?? res.status}`);
  return out;
}

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing <${what}>\n\n${usage}`);
  return v;
}

main(process.argv.slice(2)).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
