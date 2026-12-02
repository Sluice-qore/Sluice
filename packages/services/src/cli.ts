#!/usr/bin/env -S npx tsx
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { bytesToHex, formatEther, hexToBytes, hexToString, isAddress, keccak256, maxUint256 } from "viem";
import {
  alarmText,
  attestText,
  buildReceipt,
  exitText,
  guardText,
  KIND_CANCEL,
  KIND_FREEZE,
  KIND_UNFREEZE,
  policyText,
  readReceipt,
  receiptJson,
  referenceHash,
  resumeText,
  vetoText,
  signinText,
  signText,
  openingsOf,
  stateDigest,
  takeoverText,
  transferText,
  verifyReceipt,
  ZERO_ADDRESS,
} from "@exitgov/core";
import type { AccountProof, Address, BatchHeader, Hex, Opening, Payment } from "@exitgov/core";
import { deployAdjudicator, deployGovernor, publicClient, read, readOps, write, writeCourt, writeHatch, writeOps } from "./chain.js";
import { basePort, DEPLOYMENT, deploymentFile, diana, loadDeployment, operatorApis, operators, serviceUrl, STATE_DIR } from "./config.js";
import type { Deployment } from "./config.js";
import { drillFile, drillRecord, lyingBatch } from "./drill.js";
import type { DrillKind } from "./drill.js";
import { parse, registryKemKey, sealDeposit } from "./rollup.js";
import { createKey, keyNames, loadActor } from "./keys.js";
import type { Actor } from "./keys.js";
import { balanceUqor, bankSend, kemRegistered, openWindow, pqcStatus, registerKemKey, registerPqcKey, windowLive } from "./native.js";
import { runSequencer } from "./sequencer.js";
import { runGateway } from "./gateway.js";
import { runAll } from "./supervisor.js";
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
    takeoverDelay: 1800n,
    hatchDelay: 7200n,
    policyDelay: 86400n,
    answerWindow: 3600n,
    budgetFloor: 10n * WEI,
    bondFloor: 5n * WEI,
    bondBps: 2000,
    minDeposit: WEI,
    minExit: WEI / 10n,
  },
  drill: {
    challengePeriod: 300n,
    slowPeriod: 900n,
    revealWindow: 300n,
    freezeDuration: 600n,
    inclusionDelay: 120n,
    takeoverDelay: 240n,
    hatchDelay: 600n,
    policyDelay: 300n,
    answerWindow: 180n,
    budgetFloor: 5n * WEI,
    bondFloor: WEI,
    bondBps: 2000,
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
  bind <name>                     bind the account's registered ML-DSA-87 key in the rollup contract
  fund <from> <to> <QOR>          send QOR between accounts
  deploy [--drill]                deploy from the sequencer: main, or the drill deployment's short clocks
  info                            the deployed rollup: keys, escrow, budget, books, batches, queue

  up                              run every service of the deployment we hold keys for, restarting any that stops
  gateway <port> <page dir>       serve the built page, and each service under /api/<its port>, from one port
  sequencer [name] [port]         run an operator's sequencer: active, or standing by to take over
  watchtower <name> [port] [--standby]   run a watchtower; --standby also runs its standby sequencer
  deposit <from> <QOR> [for <to>] deposit for yourself or another account; only the operators see for whom
  transfer <from> <to> <QOR> [--ref <text>]   sign a payment and send it to the sequencer; prints its promise
  exit <name> <to> <QOR>          sign an exit to any address and send it to the sequencer
  policy <name> <cap QOR> <guardian|none>     set a spending cap per hour (0: none) and a guardian
  freeze|unfreeze|cancel <guardian> <account> a guardian's action on the account it guards
  force <kind> <from> <to> [QOR]  sign any transaction and have a watchtower queue it on chain
  claim-promise <claimant> <file> claim a promise the sequencer broke (the file transfer saved)
  settle-promise <claimant> <id>  pay a claimed promise nobody answered, from its signer's bond
  attest <signer> <batch>         vouch for a batch (a watcher or the auditor)
  claim <batch> <index> [--drill] queue a final payout (the watchtowers do this themselves); --drill takes
                                  the opening from a drill's record, as the cheating operator would
  process [steps] [payer]         pay queued claims from the budget, from the sequencer's account or another
  bond <payer> <operator> <QOR>   add to an operator's bond
  takeover <operator>             take over as sequencer, once the active one is silent or unbonded
  withdraw-bond <operator> [payer]  pay an operator its bond, once nothing it signed or vouched for can cost it
  alarm <watcher> <batch> <reason 1|2|3>   freeze payouts with a signed alarm
  resume                          lift the freeze with both watchers' signatures
  veto <claim>                    while frozen, drop one queued claim with both watchers' signatures
  hatch                           open the escape hatch, once it is due
  hatch-exit <name> [receipt]     queue an account's hatch exit, with a saved account receipt for the last batch or a watchtower's proof
  refund <inbox index>            queue the refund of a deposit no batch consumed
  drill mint <from> <to> <QOR>    the active sequencer's real key signs a transfer batch that also credits it 3 QOR
  drill redirect <from> <to> <QOR>  the active sequencer's real key signs an exit whose payout goes to itself
  drill books <from> <to> <QOR>   the mint, with totals that do not balance: the contract refuses it unsent
  drill cap <from> <to> <QOR>     the active sequencer's real key signs a transfer past the sender's spending cap
  drill end|data|unrevealed|readers <from> <to> <QOR>  a header that ends elsewhere, data that does not match,
                                  data nobody can open, data sealed to the operators but not the readers
                                  (any drill: --vouch <watcher|auditor> vouches for the lie as soon as it lands)
  drill decoy <from> <to> <QOR>   the "data" lie on top of the head, even a head that lied
  drill convict <batch> [name]    convict a drill's decoy from its data (default: watcher-1)
  drill liar-exit <batch>         the sequencer takes a hatch exit from a mint drill's lying state
  receipt <name> <batch> <file>   write an account receipt (balance and rules in a batch)
  payout-receipt <batch> <index> <file>  write a payout receipt
  payment-receipt <tx hash> <reference> <file>  write a proof of payment (payer or payee)
  verify <file>                   check a receipt against the chain

  Names stand for our accounts; <to> may also be a 0x address.
  SEQUENCER and WATCHTOWER set the service URLs (default: the active operator's sequencer API, and
  the first watchtower one port above the deployment's base port). SERVICES=<url> uses hosted
  services, the one on port p at <url>/p.`;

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
    case "bind": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "name"));
      if (BigInt((await read(d.rollup, "keyHash", [a.evm])) as Hex) !== 0n) {
        console.log(`${a.name}'s key is already bound`);
        return;
      }
      const r = await write(a, d.rollup, "bindKey", [a.evm]);
      console.log(`${a.name}'s ML-DSA-87 key bound in the contract: ${r.transactionHash}`);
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
      const [seq, w1, w2, r1, r2] = await Promise.all(["sequencer", "watcher-1", "watcher-2", "auditor", "reader-2"].map(loadActor));
      const watchers = [w1!.evm, w2!.evm].sort();
      const readers = [r1!.evm, r2!.evm];
      const adjudicator = await deployAdjudicator(seq!);
      console.log(`Adjudicator ${adjudicator.address} in block ${adjudicator.block}: ${adjudicator.hash}`);
      const { hatchDelay, ...rest } = p;
      const config = {
        chainId: diana.chainId,
        sequencer: seq!.evm,
        watchers,
        readers,
        adjudicator: adjudicator.address,
        resumeQuorum: 2,
        ...rest,
        burstBps: 200,
        refillBpsPerHour: 2000,
        maxTxsPerBatch: 32,
      };
      const { hatch, governor: g } = await deployGovernor(seq!, config, hatchDelay, p.bondFloor);
      console.log(`Hatch ${hatch.address} in block ${hatch.block}: ${hatch.hash}`);
      const kemKeys = await Promise.all([seq!.evm, ...watchers, ...readers].map(async (a) => bytesToHex(await registryKemKey(a))));
      const record: Deployment = {
        network: diana.chainId,
        version: 7,
        rollup: g.address,
        adjudicator: adjudicator.address,
        promiseCourt: ((await read(g.address, "promiseCourt")) as Address).toLowerCase() as Address,
        operators: ((await read(g.address, "operators")) as Address).toLowerCase() as Address,
        hatch: hatch.address,
        deployTx: g.hash,
        deployBlock: hatch.block,
        sequencer: seq!.evm,
        watchers,
        auditor: readers[0]!,
        readers,
        kemKeys,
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
      const held = keyNames();
      for (const name of ["sequencer", "watcher-1", "watcher-2", "auditor", "reader-2"].filter((n) => held.includes(n))) {
        const a = await loadActor(name);
        const bound = await read(d.rollup, "keyHash", [a.evm]);
        console.log(`${name.padEnd(10)} bound key ${bound === keccak256(bytesToHex(a.pq.publicKey)) ? "matches" : "DIFFERS FROM"} our ML-DSA-87 key`);
      }
      const ops = d.operators!;
      const [active, era, minBond, hatchPool, room, reserve, escrow, batches, attested, inbox, inboxEnd, claims, head, frozenUntil, budget, hatchOpen] = await Promise.all([
        readOps(ops, "sequencer"),
        readOps(ops, "era"),
        readOps(ops, "minBond"),
        readOps(ops, "hatchPool"),
        readOps(ops, "depositRoom"),
        read(d.rollup, "reserve"),
        read(d.rollup, "escrow"),
        read(d.rollup, "batchCount"),
        read(d.rollup, "attestedCount"),
        read(d.rollup, "inboxLength"),
        read(d.rollup, "headInboxEnd"),
        read(d.rollup, "claimCount"),
        read(d.rollup, "queueHead"),
        read(d.rollup, "frozenUntil"),
        read(d.rollup, "budgetNow"),
        read(d.rollup, "hatchOpen"),
      ]);
      const [available, capacity, perHour] = budget as readonly [bigint, bigint, bigint];
      const last = (batches as bigint) > 0n ? ((await read(d.rollup, "getBatch", [(batches as bigint) - 1n])) as { supply: bigint; exited: bigint }) : null;
      const [supply, exited] = [last?.supply ?? 0n, last?.exited ?? 0n];
      const frozen = Number(frozenUntil) * 1000 > Date.now();
      const bonds = await Promise.all(operators(d).map(async (o) => `${o}${(o as string) === (active as string).toLowerCase() ? " (active)" : ""} ${formatEther((await readOps(ops, "bondOf", [o])) as bigint)} QOR`));
      console.log(`sequencer era ${era}; operators and bonds: ${bonds.join(", ")}; minimum bond ${formatEther(minBond as bigint)} QOR`);
      console.log(`readers: ${(d.readers ?? []).join(", ")}${(hatchPool as bigint) > 0n ? `; hatch pool ${formatEther(hatchPool as bigint)} QOR` : ""}`);
      const roomText = (room as bigint) === maxUint256 ? "no limit" : `${formatEther(room as bigint)} QOR more`;
      console.log(`escrow ${formatEther(escrow as bigint)} QOR, taking ${roomText}; reserve ${formatEther(reserve as bigint)} QOR`);
      console.log(`books: ${formatEther(supply)} QOR in accounts + ${formatEther(exited)} QOR sent out = ${formatEther(supply + exited)} QOR deposited`);
      console.log(`budget ${formatEther(available)} of ${formatEther(capacity)} QOR, refill ${formatEther(perHour)} QOR an hour${frozen ? `, FROZEN until ${new Date(Number(frozenUntil) * 1000).toISOString()}` : ""}`);
      console.log(`batches ${batches} (${attested} attested), inbox ${inboxEnd} of ${inbox} consumed, claims ${claims} (next to pay: ${head})${hatchOpen ? ", HATCH OPEN" : ""}`);
      return;
    }
    case "up":
      return runAll();
    case "gateway": {
      const base = basePort();
      return runGateway(Number(need(args[0], "port")), [0, 1, 2, 3, 4, 5, 6].map((k) => base + k), need(args[1], "page dir"));
    }
    case "sequencer": {
      const name = args[0] ?? "sequencer";
      const port = args[1] ? Number(args[1]) : operatorPort(loadDeployment(), (await loadActor(name)).evm);
      return runSequencer(name, port, 10_000);
    }
    case "watchtower": {
      const name = need(args[0], "name");
      const port = args[1] && !args[1].startsWith("--") ? Number(args[1]) : basePort() + 1;
      const standby = args.includes("--standby") ? operatorPort(loadDeployment(), (await loadActor(name)).evm) : undefined;
      return runWatchtower(name, port, 3_000, standby);
    }
    case "deposit": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "from"));
      const amount = toWei(need(args[1], "QOR"));
      const recipient = args[2] === "for" ? await address(need(args[3], "to")) : a.evm;
      const kemKeys = (d.kemKeys ?? []).map((k) => hexToBytes(k));
      if (kemKeys.length === 0) throw new Error(`${DEPLOYMENT} records no ML-KEM keys to seal the deposit to`);
      const { commitment, sealed } = sealDeposit(d.rollup, kemKeys, recipient, bytesToHex(randomBytes(32)));
      const r = await write(a, d.rollup, "deposit", [commitment, sealed], amount);
      console.log(`deposited ${formatEther(amount)} QOR${recipient === a.evm ? "" : ` for ${recipient}`}, sealed to the operators: ${r.transactionHash}`);
      return;
    }
    case "transfer":
    case "exit": {
      const d = loadDeployment();
      const from = await loadActor(need(args[0], "name"));
      const to = await address(need(args[1], "to"));
      const amount = toWei(need(args[2], "QOR"));
      const reference = flag("--ref") ?? "";
      const nonce = await nextNonce(await sequencerApi(d), d, from, "pending");
      const ref = referenceHash(reference);
      const text = cmd === "transfer" ? transferText(d.rollup, from.evm, to, amount, nonce, ref) : exitText(d.rollup, from.evm, to, amount, nonce);
      const signature = signText(from.pq, diana.chainId, text);
      const res = await api(await sequencerApi(d), "/tx", { kind: cmd, from: from.evm, to, amount: amount.toString(), nonce: nonce.toString(), ref, signature });
      console.log(`signed and queued (position ${res.position}):\n${text}`);
      if (res.promise) {
        const file = `${STATE_DIR}/promises/${res.promise.txHash}.json`;
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ ...res.promise, reference, payer: from.evm, transferSignature: signature }, null, 2) + "\n");
        console.log(`promised: in batch ${res.promise.batch} or earlier, by ${new Date(Number(res.promise.by) * 1000).toISOString()}; saved to ${file}`);
      }
      return;
    }
    case "policy": {
      const d = loadDeployment();
      const from = await loadActor(need(args[0], "name"));
      const cap = toWei(need(args[1], "cap QOR"));
      const guardian = need(args[2], "guardian|none") === "none" ? ZERO_ADDRESS : await address(args[2]!);
      const nonce = await nextNonce(await sequencerApi(d), d, from, "pending");
      const text = policyText(d.rollup, from.evm, cap, guardian, nonce);
      const signature = signText(from.pq, diana.chainId, text);
      await api(await sequencerApi(d), "/tx", { kind: "policy", from: from.evm, to: guardian, amount: cap.toString(), nonce: nonce.toString(), signature });
      console.log(`signed and queued:\n${text}`);
      return;
    }
    case "freeze":
    case "unfreeze":
    case "cancel": {
      const d = loadDeployment();
      const guardian = await loadActor(need(args[0], "guardian"));
      const account = await address(need(args[1], "account"));
      const kind = cmd === "freeze" ? KIND_FREEZE : cmd === "unfreeze" ? KIND_UNFREEZE : KIND_CANCEL;
      const nonce = await nextNonce(await sequencerApi(d), d, guardian, "pending");
      const text = guardText(d.rollup, kind, guardian.evm, account, nonce);
      const signature = signText(guardian.pq, diana.chainId, text);
      await api(await sequencerApi(d), "/tx", { kind: cmd, from: guardian.evm, to: account, amount: "0", nonce: nonce.toString(), signature });
      console.log(`signed and queued:\n${text}`);
      return;
    }
    case "force": {
      // Forcing is for when the sequencer is the problem, so the nonce comes from a watchtower's verified copy.
      const d = loadDeployment();
      const kind = need(args[0], "kind");
      const from = await loadActor(need(args[1], "from"));
      const to = kind === "policy" && args[2] === "none" ? ZERO_ADDRESS : await address(need(args[2], "to"));
      const amount = args[3] ? toWei(args[3]) : 0n;
      const nonce = await nextNonce(WATCHTOWER, d, from, "account");
      const texts: Record<string, () => string> = {
        transfer: () => transferText(d.rollup, from.evm, to, amount, nonce),
        exit: () => exitText(d.rollup, from.evm, to, amount, nonce),
        policy: () => policyText(d.rollup, from.evm, amount, to, nonce),
        freeze: () => guardText(d.rollup, KIND_FREEZE, from.evm, to, nonce),
        unfreeze: () => guardText(d.rollup, KIND_UNFREEZE, from.evm, to, nonce),
        cancel: () => guardText(d.rollup, KIND_CANCEL, from.evm, to, nonce),
      };
      if (!texts[kind]) throw new Error(`cannot force a ${kind}\n\n${usage}`);
      const text = texts[kind]!();
      const signature = signText(from.pq, diana.chainId, text);
      const res = await api(WATCHTOWER, "/force", { kind, from: from.evm, to, amount: amount.toString(), nonce: nonce.toString(), signature });
      console.log(`forced on chain as inbox entry ${res.inboxIndex}: ${res.tx}\n${text}`);
      return;
    }
    case "claim-promise": {
      const d = loadDeployment();
      const claimant = await loadActor(need(args[0], "claimant"));
      const p = JSON.parse(readFileSync(need(args[1], "file"), "utf8")) as {
        sequencer: Address;
        txHash: Hex;
        to: Address;
        amount: string;
        batch: string;
        by: string;
        signature: Hex;
        pubkey: Hex;
      };
      const r = await writeCourt(claimant, d.promiseCourt!, "claimPromise", [p.sequencer, p.txHash, p.to, BigInt(p.amount), BigInt(p.batch), BigInt(p.by), p.pubkey, p.signature]);
      console.log(`claimed the promise for ${p.txHash}: ${r.transactionHash}`);
      return;
    }
    case "settle-promise": {
      const d = loadDeployment();
      const r = await writeCourt(await loadActor(need(args[0], "claimant")), d.promiseCourt!, "settlePromise", [need(args[1], "id") as Hex]);
      console.log(`settled: ${r.transactionHash}`);
      return;
    }
    case "attest": {
      const d = loadDeployment();
      const signer = await loadActor(need(args[0], "signer"));
      const b = BigInt(need(args[1], "batch"));
      const bt = (await read(d.rollup, "getBatch", [b])) as { postState: `0x${string}`; dataHash: `0x${string}` };
      const sig = signText(signer.pq, diana.chainId, attestText(d.rollup, signer.evm, b, bt.postState, bt.dataHash));
      const r = await writeOps(signer, d.operators!, "attest", [b, signer.evm, bytesToHex(signer.pq.publicKey), sig]);
      console.log(`${signer.name} attested batch ${b}: ${r.transactionHash}`);
      return;
    }
    case "claim": {
      const d = loadDeployment();
      const b = BigInt(need(args[0], "batch"));
      const i = Number(need(args[1], "index"));
      // --drill: the opening from a drill's own record, as the operator that told the lie would claim it.
      const opening = args.includes("--drill")
        ? openingsOf(d.rollup, ...((s: { header: BatchHeader; plaintext: Hex }) => [s.header, s.plaintext] as const)(parse(readFileSync(drillFile(b), "utf8"))))![i]!
        : revive(((await api(WATCHTOWER, `/payout?batch=${b}&index=${i}`)) as { opening: Opening }).opening);
      const r = await write(await loadActor("sequencer"), d.rollup, "claimPayout", [b, opening]);
      console.log(`claimed ${formatEther(opening.payAmount)} QOR to ${opening.payTo} from batch ${b}: ${r.transactionHash}`);
      return;
    }
    case "process": {
      const r = await write(await loadActor(args[1] ?? "sequencer"), loadDeployment().rollup, "processQueue", [BigInt(args[0] ?? 10)]);
      console.log(`processed: ${r.transactionHash}`);
      return;
    }
    case "bond": {
      const d = loadDeployment();
      const [payer, operator] = await Promise.all([loadActor(need(args[0], "payer")), address(need(args[1], "operator"))]);
      const r = await writeOps(payer, d.operators!, "postBond", [operator], toWei(need(args[2], "QOR")));
      console.log(`bond posted for ${operator}: ${formatEther((await readOps(d.operators!, "bondOf", [operator])) as bigint)} QOR. ${r.transactionHash}`);
      return;
    }
    case "takeover": {
      const d = loadDeployment();
      const op = await loadActor(need(args[0], "operator"));
      const era = (await readOps(d.operators!, "era")) as bigint;
      const signature = signText(op.pq, diana.chainId, takeoverText(d.rollup, op.evm, era));
      const r = await writeOps(op, d.operators!, "takeOver", [op.evm, bytesToHex(op.pq.publicKey), signature]);
      console.log(`${op.name} is the sequencer from era ${era + 1n}: ${r.transactionHash}`);
      return;
    }
    case "withdraw-bond": {
      const d = loadDeployment();
      const op = await address(need(args[0], "operator"));
      const r = await writeOps(await loadActor(args[1] ?? "sequencer"), d.operators!, "withdrawBond", [op]);
      console.log(`paid ${op} its bond: ${r.transactionHash}`);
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
    case "veto": {
      const d = loadDeployment();
      const claimId = BigInt(need(args[0], "claim"));
      const ws = (await Promise.all(["watcher-1", "watcher-2"].map(loadActor))).sort((x, y) => (x.evm < y.evm ? -1 : 1));
      const sigs = ws.map((w) => signText(w.pq, diana.chainId, vetoText(d.rollup, w.evm, claimId)));
      const r = await write(ws[0]!, d.rollup, "veto", [claimId, ws.map((w) => w.evm), ws.map((w) => bytesToHex(w.pq.publicKey)), sigs]);
      console.log(`claim ${claimId} vetoed by both watchers: ${r.transactionHash}`);
      return;
    }
    case "hatch": {
      const r = await writeHatch(await loadActor("watcher-1"), loadDeployment().hatch!, "open", []);
      console.log(`escape hatch opened: ${r.transactionHash}`);
      return;
    }
    case "hatch-exit": {
      const d = loadDeployment();
      const a = await loadActor(need(args[0], "name"));
      // A saved account receipt for the last batch needs nobody; otherwise a watchtower builds the proof.
      const saved = args[1] ? readReceipt(readFileSync(args[1], "utf8")) : null;
      if (saved && saved.kind !== "account") throw new Error(`${args[1]} is not an account receipt`);
      const p = saved?.kind === "account"
        ? saved.account
        : revive(((await api(WATCHTOWER, `/proof/${a.evm}`, undefined, await signIn(WATCHTOWER, d, a))) as { proof: AccountProof }).proof);
      const r = await writeHatch(a, d.hatch!, "hatchExit", [p]);
      console.log(`hatch exit of ${formatEther(p.balance)} QOR queued: ${r.transactionHash}`);
      return;
    }
    case "refund": {
      const r = await writeHatch(await loadActor("watcher-1"), loadDeployment().hatch!, "refundDeposit", [BigInt(need(args[0], "inbox index"))]);
      console.log(`refund queued: ${r.transactionHash}`);
      return;
    }
    case "drill": {
      const d = loadDeployment();
      if (args[0] === "convict") {
        const b = BigInt(need(args[1], "batch"));
        const { salt, plaintext } = drillRecord(b);
        const r = await write(await loadActor(args[2] ?? "watcher-1"), d.rollup, "challengeData", [b, salt, plaintext]);
        console.log(`convicted drill batch ${b} from its data in block ${r.blockNumber}: ${r.transactionHash}`);
        return;
      }
      if (args[0] === "liar-exit") {
        const b = BigInt(need(args[1], "batch"));
        const { liar } = drillRecord(b);
        if (!liar) throw new Error(`drill batch ${b} was not a mint`);
        const r = await writeHatch(await activeActor(d), d.hatch!, "hatchExit", [liar]);
        console.log(`the liar's hatch exit of ${formatEther(liar.balance)} QOR from batch ${b} queued: ${r.transactionHash}`);
        return;
      }
      const kind = need(args[0], "mint|redirect|books|cap|end|data|unrevealed|readers|decoy") as DrillKind;
      if (!["mint", "redirect", "books", "cap", "end", "data", "unrevealed", "readers", "decoy"].includes(kind)) throw new Error(`no drill named ${kind}\n\n${usage}`);
      const [seq, from] = await Promise.all([activeActor(d), loadActor(need(args[1], "from"))]);
      const res = await lyingBatch(d, seq.name, seq, from, kind, await address(need(args[2], "to")), toWei(need(args[3], "QOR")));
      console.log(`lying batch ${res.index} submitted in block ${res.receipt.blockNumber}: ${res.receipt.transactionHash}`);
      const voucher = flag("--vouch");
      if (voucher) {
        const signer = await loadActor(voucher);
        const bt = (await read(d.rollup, "getBatch", [res.index])) as { postState: Hex; dataHash: Hex };
        const sig = signText(signer.pq, diana.chainId, attestText(d.rollup, signer.evm, res.index, bt.postState, bt.dataHash));
        const r = await writeOps(signer, d.operators!, "attest", [res.index, signer.evm, bytesToHex(signer.pq.publicKey), sig]);
        console.log(`${signer.name} vouched for it in block ${r.blockNumber}: ${r.transactionHash}`);
      }
      if (kind === "mint") console.log(`honest state ${stateDigest(res.honest.post)}\nclaimed state ${stateDigest(res.lie.post)} (credits the sequencer 3 QOR; the totals still balance)`);
      else if (kind === "redirect") console.log(`the exit names ${res.honest.payTo}; the batch pays ${res.lie.payTo}`);
      else if (kind === "cap") console.log(`the transfer fits ${from.name}'s cap only an hour from now; the batch is stamped with the time now`);
      else if (kind === "end") console.log("the header names an accounts root the transfer does not reach");
      else if (kind === "data") console.log("the sealed plaintext does not rebuild the header's transitions root");
      else if (kind === "decoy") console.log(`a batch on top of the head whose data does not rebuild it: convict it with drill convict ${res.index}`);
      else if (kind === "unrevealed") console.log("the data is sealed as bytes nobody can open, and this sequencer will not reveal it");
      else console.log("an honest transfer, sealed to the operators but not to the readers");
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
    case "payment-receipt": {
      const d = loadDeployment();
      const tx = need(args[0], "tx hash");
      const res = (await api(WATCHTOWER, `/payment/${tx}`)) as { batch: string; opening: Opening; body: { from: Address; to: Address; amount: string; nonce: string; signature: Hex; pubkey: Hex } };
      const payment: Payment = {
        opening: revive(res.opening),
        from: res.body.from,
        to: res.body.to,
        amount: BigInt(res.body.amount),
        nonce: BigInt(res.body.nonce),
        reference: need(args[1], "reference"),
        signature: res.body.signature,
        pubkey: res.body.pubkey,
      };
      const r = await buildReceipt(publicClient, { rollup: d.rollup, chainId: diana.chainId, deployBlock: BigInt(d.deployBlock), batch: BigInt(res.batch), payment });
      writeFileSync(need(args[2], "file"), receiptJson(r) + "\n");
      console.log(`proof of payment for ${tx} in batch ${res.batch} written to ${args[2]}`);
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

const WATCHTOWER = process.env.WATCHTOWER ?? serviceUrl(basePort() + 1);

/** The active sequencer's API: the operator the contract names now. */
async function sequencerApi(d: Deployment): Promise<string> {
  if (process.env.SEQUENCER) return process.env.SEQUENCER;
  const active = ((await readOps(d.operators!, "sequencer")) as Address).toLowerCase();
  const url = operatorApis(d).get(active);
  if (!url) throw new Error(`no API known for the active sequencer ${active}; set SEQUENCER`);
  return url;
}

function operatorPort(d: Deployment, operator: Address): number {
  const url = operatorApis(d).get(operator.toLowerCase());
  if (!url) throw new Error(`${operator} is not an operator of ${DEPLOYMENT}`);
  return Number(new URL(url).port);
}

/** Our key for the operator the contract names as the sequencer now. */
async function activeActor(d: Deployment): Promise<Actor> {
  const active = ((await readOps(d.operators!, "sequencer")) as Address).toLowerCase();
  for (const name of keyNames()) {
    const a = await loadActor(name);
    if (a.evm === active) return a;
  }
  throw new Error(`the active sequencer ${active} is not one of our keys`);
}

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

const BIGINT_FIELDS = ["balance", "nonce", "payAmount", "cap", "allowance", "last", "pendingCap", "pendingAt"];

/** The services send bigints as decimal strings; turn a proof's or opening's numbers back into bigints. */
function revive<T>(v: T): T {
  return JSON.parse(JSON.stringify(v), (k, x) => (typeof x === "string" && /^\d+$/.test(x) && BIGINT_FIELDS.includes(k) ? BigInt(x) : x)) as T;
}

/** The account's next nonce: the sequencer's pending state, or a watchtower's verified copy. */
async function nextNonce(base: string, d: Deployment, a: Actor, field: "pending" | "account"): Promise<bigint> {
  const token = await signIn(base, d, a);
  const res = await api(base, `/account/${a.evm}`, undefined, token);
  return BigInt(res[field].nonce);
}

/** The value after a flag such as --ref, if given. */
function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing <${what}>\n\n${usage}`);
  return v;
}

main(process.argv.slice(2)).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
