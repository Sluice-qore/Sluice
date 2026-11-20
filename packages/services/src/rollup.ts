import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { open, seal } from "@qorechain/qoreseal";
import { qoreAddresses } from "@qorechain/sdk";
import { bytesToHex, concat, decodeFunctionData, hexToBytes, keccak256, parseEventLogs, toHex } from "viem";
import type { Hash, Hex } from "viem";
import { checkBatch, decodePlaintext, KIND_DEPOSIT, RollupState } from "@exitgov/core";
import type { Address, BatchHeader, Rules } from "@exitgov/core";
import { exitGovernorAbi } from "./artifact.js";
import { publicClient, read } from "./chain.js";
import { diana, STATE_DIR } from "./config.js";
import type { Deployment } from "./config.js";
import type { Actor } from "./keys.js";

export const purpose = (rollup: Address, index: bigint) => `exitgov-batch:${rollup}:${index}`;

/**
 * Keys as the contract has bound them. A key is used only if the registry's current key hashes
 * to the contract's snapshot, so neither service trusts a key the contract would not.
 */
export class BoundKeys {
  private cache = new Map<string, Uint8Array | null>();

  constructor(private rollup: Address) {}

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
    // This route takes only the qor1 form; the KEM route takes either.
    const res = await fetch(`${diana.rest}/qorechain/pqc/v1/account/${qoreAddresses({ evm: account }).cosmos}`);
    const body = (await res.json()) as { found?: boolean; account?: { public_key?: string } };
    if (!body.found || !body.account?.public_key) return null;
    const key = new Uint8Array(Buffer.from(body.account.public_key, "base64"));
    return keccak256(key) === bound ? key : null;
  }

  rules(): Rules {
    return {
      rollup: this.rollup,
      chainId: diana.chainId,
      boundKey: (a) => this.cache.get(a.toLowerCase()) ?? undefined,
    };
  }
}

export async function depositAt(rollup: Address, index: bigint): Promise<{ to: Address; amount: bigint }> {
  const [to, amount] = (await read(rollup, "depositQueue", [index])) as readonly [Address, bigint];
  return { to: to.toLowerCase() as Address, amount };
}

export interface SubmittedBatch {
  header: BatchHeader;
  sealedPayload: Hex;
  txHash: Hash;
  block: bigint;
}

/** The submitBatch calls behind BatchSubmitted events from `fromBlock` on, in order. */
export async function submittedBatches(rollup: Address, fromBlock: bigint): Promise<SubmittedBatch[]> {
  const logs = await publicClient.getLogs({ address: rollup, fromBlock, toBlock: "latest" });
  const events = parseEventLogs({ abi: exitGovernorAbi, logs, eventName: "BatchSubmitted" });
  const out: SubmittedBatch[] = [];
  for (const ev of events) {
    const tx = await publicClient.getTransaction({ hash: ev.transactionHash });
    const call = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input });
    if (call.functionName !== "submitBatch") continue;
    const [h, , , sealedPayload] = call.args as readonly [BatchHeader, Hex, Hex, Hex];
    out.push({ header: { ...h, txCount: Number(h.txCount) }, sealedPayload, txHash: ev.transactionHash, block: ev.blockNumber });
  }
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

export function senders(plaintext: Hex): Address[] {
  return (decodePlaintext(plaintext) ?? []).filter((e) => e.kind !== KIND_DEPOSIT).map((e) => e.from);
}

export const savedBatchFile = (i: bigint) => resolve(STATE_DIR, "sequencer", `batch-${i}.json`);

/** The committed state, rebuilt from the batches the sequencer saved and checked against the chain. */
export async function rebuildFromSaved(d: Deployment, keys: BoundKeys) {
  let state = new RollupState(d.rollup);
  const snapshots = new Map<bigint, RollupState>();
  const count = (await read(d.rollup, "batchCount")) as bigint;
  const onChain = await submittedBatches(d.rollup, BigInt(d.deployBlock));
  for (let i = 0n; i < count; i++) {
    const live = onChain.filter((b) => b.header.index === i).at(-1);
    if (!live || !existsSync(savedBatchFile(i))) throw new Error(`no saved plaintext for live batch ${i}`);
    const saved = parse(readFileSync(savedBatchFile(i), "utf8")) as { salt: Hex; plaintext: Hex };
    const deposits = new Map<bigint, { to: Address; amount: bigint }>();
    for (let j = live.header.depositsStart; j < live.header.depositsEnd; j++) deposits.set(j, await depositAt(d.rollup, j));
    await keys.load(senders(saved.plaintext));
    const v = checkBatch({ state, rules: keys.rules(), header: live.header, salt: saved.salt, plaintext: saved.plaintext, deposit: (x) => deposits.get(x) });
    if (v.kind !== "ok") throw new Error(`saved batch ${i} does not replay: ${v.kind}`);
    state = v.next;
    snapshots.set(i, state.clone());
  }
  return { state, snapshots };
}
