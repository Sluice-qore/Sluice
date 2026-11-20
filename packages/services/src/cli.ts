#!/usr/bin/env -S npx tsx
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bytesToHex, hexToString, keccak256 } from "viem";
import { deployAdjudicator, deployGovernor, read, write } from "./chain.js";
import { diana, loadDeployment, ROOT } from "./config.js";
import type { Deployment } from "./config.js";
import { createKey, keyNames, loadActor } from "./keys.js";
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
  info                          the deployed rollup: bound keys, escrow, budget, batches, queue`;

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

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing <${what}>\n\n${usage}`);
  return v;
}

main(process.argv.slice(2)).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
