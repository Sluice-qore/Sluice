import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { open, seal } from "@qorechain/qoreseal";
import { qoreAddresses } from "@qorechain/sdk";
import { bytesToHex, concat, decodeAbiParameters, encodeAbiParameters, hexToBytes, keccak256, maxUint256, parseEventLogs, toHex } from "viem";
import type { Hex } from "viem";
import { checkBatch, commitment, decodePlaintext, exitGovernorAbi, isUserKind, RollupState, submittedBatches } from "@exitgov/core";
import type { Address, BatchHeader, InboxEntry, Rules } from "@exitgov/core";
import { getLogs, publicClient, read } from "./chain.js";
import { diana, STATE_DIR } from "./config.js";
import type { Deployment } from "./config.js";
import type { Actor } from "./keys.js";

export const purpose = (rollup: Address, index: bigint) => `exitgov-batch:${rollup}:${index}`;
export const depositPurpose = (rollup: Address) => `exitgov-deposit:${rollup}`;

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
    private policyDelay: bigint,
  ) {}

  static async for(rollup: Address): Promise<BoundKeys> {
    const [minExit, policyDelay] = (await Promise.all([read(rollup, "minExit"), read(rollup, "policyDelay")])) as [bigint, bigint];
    return new BoundKeys(rollup, minExit, policyDelay);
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
      policyDelay: this.policyDelay,
      boundKey: (a) => this.cache.get(a.toLowerCase()) ?? undefined,
    };
  }
}

export async function inboxAt(rollup: Address, index: bigint): Promise<InboxEntry> {
  const [account, kind, inner, time, to, nonce, amount, data] = (await read(rollup, "inbox", [index])) as readonly [
    Address,
    number,
    number,
    bigint,
    Address,
    bigint,
    bigint,
    Hex,
  ];
  if (kind !== 1 && kind !== 4) throw new Error(`inbox entry ${index} has kind ${kind}`);
  const lower = (a: Address) => a.toLowerCase() as Address;
  return { kind, index, account: lower(account), inner, to: lower(to), amount, nonce, data, time };
}

/**
 * Seals a deposit's opening, abi.encode(recipient, salt), to the sequencer, the watchers and the
 * auditor (SPEC section 7). Only the commitment goes on chain in the clear.
 */
export function sealDeposit(rollup: Address, kemKeys: Uint8Array[], recipient: Address, salt: Hex): { commitment: Hex; sealed: Hex } {
  const opening = encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [recipient, salt]);
  const envelope = seal({
    chainId: diana.chainId,
    purpose: depositPurpose(rollup),
    recipients: kemKeys.map((k) => ({ mlkemPublicKey: k })),
    plaintext: hexToBytes(opening),
    mode: "mlkem",
  });
  return { commitment: commitment(recipient, salt), sealed: bytesToHex(envelope) };
}

/** A deposit's opening, if the actor can decrypt it and it matches the commitment; otherwise undefined, and the deposit is void. */
export function openDeposit(actor: Actor, rollup: Address, sealed: Hex, data: Hex): InboxEntry["opening"] {
  try {
    const bytes = open({ chainId: diana.chainId, purpose: depositPurpose(rollup), envelope: hexToBytes(sealed), keys: actor.seal });
    const [recipient, salt] = decodeAbiParameters([{ type: "address" }, { type: "bytes32" }], toHex(bytes));
    const lower = recipient.toLowerCase() as Address;
    return BigInt(lower) !== 0n && commitment(lower, salt) === data ? { recipient: lower, salt } : undefined;
  } catch {
    return undefined;
  }
}

/** Every deposit's sealed opening, by inbox index, from the DepositQueued events. */
export async function sealedOpenings(rollup: Address, fromBlock: bigint, toBlock?: bigint): Promise<Map<bigint, Hex>> {
  const logs = await getLogs(rollup, fromBlock, toBlock ?? (await publicClient.getBlockNumber({ cacheTime: 0 })));
  const events = parseEventLogs({ abi: exitGovernorAbi, logs, eventName: "DepositQueued" });
  return new Map(events.map((e) => [e.args.inboxIndex, e.args.sealedOpening]));
}

/** The transitions of batch b whose payout a late proof convicted (SPEC section 11). */
export async function convictedPayouts(rollup: Address, b: bigint, txCount: number): Promise<Set<number>> {
  const claims = (await Promise.all(Array.from({ length: txCount }, (_, i) => read(rollup, "payoutClaim", [(b << 32n) | BigInt(i)])))) as bigint[];
  return new Set(claims.flatMap((c, i) => (c === maxUint256 ? [i] : [])));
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

/** The signers whose bound keys a replay of this plaintext needs. */
export function senders(plaintext: Hex): Address[] {
  return (decodePlaintext(plaintext) ?? []).filter((e) => isUserKind(e.kind)).map((e) => e.from);
}

/** Where an operator keeps the batches it opened or wrote: salt, plaintext and header, by index. */
export const savedBatchFile = (name: string, i: bigint) => resolve(STATE_DIR, name, `batch-${i}.json`);

export interface SavedBatch {
  header: BatchHeader;
  salt: Hex;
  plaintext: Hex;
}

/**
 * The rollup's state as the chain's live batches leave it, kept by one operator. Each batch is
 * read from the operator's saved copy, or opened from its calldata with the operator's ML-KEM key
 * and saved, then replayed; a batch that does not replay stops the ledger, since no honest
 * operator builds on it. Every operator can follow every batch, because batches are sealed to all
 * of them (SPEC section 17).
 */
export class Ledger {
  state: RollupState;
  snapshots = new Map<bigint, RollupState>();

  constructor(
    private d: Deployment,
    private me: Actor,
    private name: string,
    private keys: BoundKeys,
  ) {
    this.state = new RollupState(d.rollup);
    mkdirSync(dirname(savedBatchFile(name, 0n)), { recursive: true });
  }

  get next(): bigint {
    return BigInt(this.snapshots.size);
  }

  saved(i: bigint): SavedBatch | null {
    const file = savedBatchFile(this.name, i);
    return existsSync(file) ? (parse(readFileSync(file, "utf8")) as SavedBatch) : null;
  }

  save(b: SavedBatch) {
    writeFileSync(savedBatchFile(this.name, b.header.index), stringify(b));
  }

  /** Records a batch this operator just submitted. */
  append(b: SavedBatch, state: RollupState) {
    this.save(b);
    this.state = state;
    this.snapshots.set(b.header.index, state.clone());
  }

  /** Catches up with the chain: rolls back rejected batches, then replays new ones. Returns the number rolled back. */
  async sync(): Promise<bigint> {
    const count = (await read(this.d.rollup, "batchCount")) as bigint;
    let dropped = 0n;
    if (count < this.next) {
      dropped = this.next - count;
      this.state = count === 0n ? new RollupState(this.d.rollup) : this.snapshots.get(count - 1n)!.clone();
      for (let i = count; this.snapshots.has(i); i++) this.snapshots.delete(i);
    }
    if (count === this.next) return dropped;
    const onChain = await submittedBatches(publicClient, this.d.rollup, BigInt(this.d.deployBlock));
    for (let i = this.next; i < count; i++) {
      const live = onChain.filter((b) => b.header.index === i).at(-1);
      if (!live) throw new Error(`live batch ${i} has no submission`);
      let b = this.saved(i);
      if (!b || b.header.dataHash !== live.header.dataHash) {
        const opened = openBatch(this.me, this.d.rollup, i, live.sealedPayload);
        if (!opened) throw new Error(`cannot open batch ${i}`);
        b = { header: live.header, ...opened };
      }
      const entries = await inboxRange(this.d.rollup, live.header.inboxStart, live.header.inboxEnd);
      await this.keys.load(senders(b.plaintext));
      const check = (convicted?: (x: number) => boolean) =>
        checkBatch({
          state: this.state,
          rules: this.keys.rules(),
          header: live.header,
          salt: b.salt,
          plaintext: b.plaintext,
          inbox: (x) => entries.find((e) => e.index === x),
          convicted,
        });
      let v = check();
      // A payout that lied in a final batch is repaired on chain and the batch stays (SPEC section
      // 11): once each such payout is convicted, the rollup carries on from its honest state.
      if (v.kind === "challengeTransition" && v.payoutOnly) {
        const convicted = await convictedPayouts(this.d.rollup, i, live.header.txCount);
        v = check((x) => convicted.has(x));
      }
      if (v.kind !== "ok") throw new Error(`batch ${i} does not replay (${v.kind}); waiting for a watcher to prove it wrong`);
      this.append(b, v.next);
    }
    return dropped;
  }
}
