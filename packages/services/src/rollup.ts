import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { open, seal } from "@qorechain/qoreseal";
import { qoreAddresses } from "@qorechain/sdk";
import { bytesToHex, concat, hexToBytes, keccak256, toHex } from "viem";
import type { Hex } from "viem";
import { checkBatch, decodePlaintext, KIND_EXIT, KIND_TRANSFER, RollupState, submittedBatches } from "@exitgov/core";
import type { Address, InboxEntry, Rules } from "@exitgov/core";
import { publicClient, read } from "./chain.js";
import { diana, STATE_DIR } from "./config.js";
import type { Deployment } from "./config.js";
import type { Actor } from "./keys.js";

export const purpose = (rollup: Address, index: bigint) => `exitgov-batch:${rollup}:${index}`;

/** The ML-DSA-87 key the chain's registry holds for an account, whether or not the contract bound it. */
export async function registryKey(account: Address): Promise<Uint8Array | null> {
  // This route takes only the qor1 form; the KEM route takes either.
  const res = await fetch(`${diana.rest}/qorechain/pqc/v1/account/${qoreAddresses({ evm: account }).cosmos}`);
  const body = (await res.json()) as { found?: boolean; account?: { public_key?: string } };
  if (!body.found || !body.account?.public_key) return null;
  return new Uint8Array(Buffer.from(body.account.public_key, "base64"));
}

/**
 * Keys as the contract has bound them. A key is used only if the registry's current key hashes
 * to the contract's snapshot, so neither service trusts a key the contract would not.
 */
export class BoundKeys {
  private cache = new Map<string, Uint8Array | null>();

  constructor(
    private rollup: Address,
    private minExit: bigint,
  ) {}

  static async for(rollup: Address): Promise<BoundKeys> {
    return new BoundKeys(rollup, (await read(rollup, "minExit")) as bigint);
  }

  async load(accounts: Address[]): Promise<void> {
    await Promise.all(
      [...new Set(accounts.map((a) => a.toLowerCase()))]
        .filter((a) => !this.cache.get(a))
        .map(async (a) => this.cache.set(a, await this.fetch(a as Address))),
    );
  }

  private async fetch(account: Address): Promise<Uint8Array | null> {
    const bound = (await read(this.rollup, "keyHash", [account])) as Hex;
    if (BigInt(bound) === 0n) return null;
    const key = await registryKey(account);
    return key && keccak256(key) === bound ? key : null;
  }

  rules(): Rules {
    return {
      rollup: this.rollup,
      chainId: diana.chainId,
      minExit: this.minExit,
      boundKey: (a) => this.cache.get(a.toLowerCase()) ?? undefined,
    };
  }
}

export async function inboxAt(rollup: Address, index: bigint): Promise<InboxEntry> {
  const [account, kind, time, to, nonce, amount] = (await read(rollup, "inbox", [index])) as readonly [
    Address,
    number,
    bigint,
    Address,
    bigint,
    bigint,
  ];
  if (kind !== 1 && kind !== 4) throw new Error(`inbox entry ${index} has kind ${kind}`);
  return { kind, index, account: account.toLowerCase() as Address, to: to.toLowerCase() as Address, amount, nonce, time };
}

export async function inboxRange(rollup: Address, start: bigint, end: bigint): Promise<InboxEntry[]> {
  const out: InboxEntry[] = [];
  for (let i = start; i < end; i++) out.push(await inboxAt(rollup, i));
  return out;
}

/** The ML-KEM-1024 keys the recipients published in the chain's KEM registry. */
export async function registryKemKey(account: Address): Promise<Uint8Array> {
  const res = await fetch(`${diana.rest}/qorechain/pqc/v1/kem/${account}`);
  const body = (await res.json()) as { found?: boolean; key?: { public_key: string } };
  if (!body.found || !body.key) throw new Error(`${account} has no ML-KEM key in the registry`);
  return new Uint8Array(Buffer.from(body.key.public_key, "base64"));
}

/**
 * Seals salt || plaintext to the given registry keys. Recipients publish only their ML-KEM key
 * on chain, so the envelope is ML-KEM-1024 alone (QoreSeal's explicit "mlkem" mode).
 */
export function sealBatch(rollup: Address, index: bigint, kemKeys: Uint8Array[], salt: Hex, plaintext: Hex): Hex {
  const envelope = seal({
    chainId: diana.chainId,
    purpose: purpose(rollup, index),
    recipients: kemKeys.map((k) => ({ mlkemPublicKey: k })),
    plaintext: hexToBytes(concat([salt, plaintext])),
    mode: "mlkem",
  });
  return bytesToHex(envelope);
}

/** Opens a sealed batch with the actor's keys; null if the actor cannot read it. */
export function openBatch(actor: Actor, rollup: Address, index: bigint, sealedPayload: Hex): { salt: Hex; plaintext: Hex } | null {
  try {
    const bytes = open({ chainId: diana.chainId, purpose: purpose(rollup, index), envelope: hexToBytes(sealedPayload), keys: actor.seal });
    if (bytes.length < 32) return null;
    return { salt: toHex(bytes.slice(0, 32)), plaintext: toHex(bytes.slice(32)) };
  } catch {
    return null;
  }
}

export const stringify = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x), 2);
export const parse = (s: string) =>
  JSON.parse(s, (_, x) => (typeof x === "string" && /^\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x));

/** The senders whose bound keys a replay of this plaintext needs. */
export function senders(plaintext: Hex): Address[] {
  return (decodePlaintext(plaintext) ?? []).filter((e) => e.kind === KIND_TRANSFER || e.kind === KIND_EXIT).map((e) => e.from);
}

export const savedBatchFile = (i: bigint) => resolve(STATE_DIR, "sequencer", `batch-${i}.json`);

/** The committed state, rebuilt from the batches the sequencer saved and checked against the chain. */
export async function rebuildFromSaved(d: Deployment, keys: BoundKeys) {
  let state = new RollupState(d.rollup);
  const snapshots = new Map<bigint, RollupState>();
  const count = (await read(d.rollup, "batchCount")) as bigint;
  const onChain = await submittedBatches(publicClient, d.rollup, BigInt(d.deployBlock));
  for (let i = 0n; i < count; i++) {
    const live = onChain.filter((b) => b.header.index === i).at(-1);
    if (!live || !existsSync(savedBatchFile(i))) throw new Error(`no saved plaintext for live batch ${i}`);
    const saved = parse(readFileSync(savedBatchFile(i), "utf8")) as { salt: Hex; plaintext: Hex };
    const entries = await inboxRange(d.rollup, live.header.inboxStart, live.header.inboxEnd);
    await keys.load(senders(saved.plaintext));
    const v = checkBatch({
      state,
      rules: keys.rules(),
      header: live.header,
      salt: saved.salt,
      plaintext: saved.plaintext,
      inbox: (x) => entries.find((e) => e.index === x),
    });
    if (v.kind !== "ok") throw new Error(`saved batch ${i} does not replay: ${v.kind}`);
    state = v.next;
    snapshots.set(i, state.clone());
  }
  return { state, snapshots };
}
