#!/usr/bin/env -S npx tsx
import { createKey, keyNames, loadActor } from "./keys.js";
import { balanceUqor, bankSend, kemRegistered, openWindow, pqcStatus, registerKemKey, registerPqcKey, windowLive } from "./native.js";

const QOR = 1_000_000n; // uqor

const fmt = (uqor: bigint) => `${uqor / QOR}.${(uqor % QOR).toString().padStart(6, "0")} QOR`;

const usage = `exitgov <command>

  keys new <name>...            create accounts (mnemonics stay in .keys/)
  keys list                     list accounts and their addresses
  status [name...]              balance, ML-DSA-87 key, KEM key and EVM window
  setup <name> [--kem]          register the ML-DSA-87 key (and the ML-KEM key with --kem)
  window <name> <max QOR>       open an EVM window (17,280 blocks)
  fund <from> <to> <QOR>        send QOR between accounts`;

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
