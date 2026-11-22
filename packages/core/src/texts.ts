import { KIND_CANCEL, KIND_EXIT, KIND_FREEZE, KIND_POLICY, KIND_TRANSFER, KIND_UNFREEZE, ZERO32 } from "./types.js";
import type { Address, BatchHeader, GuardKind, Hex, UserKind } from "./types.js";

// The exact texts the contracts rebuild and check (SPEC.md sections 4, 8 to 10, 14, 16 and 19).

const addr = (a: Address) => a.toLowerCase();
const b32 = (x: Hex) => x.toLowerCase();
const dec = (v: bigint | number) => BigInt(v).toString(10);

export function signingPrefix(chainId: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(chainId)) throw new Error(`bad chain id: ${chainId}`);
  return `qorechain-msg-v1|${chainId}|`;
}

const KIND_NAMES: Record<UserKind, string> = {
  [KIND_TRANSFER]: "transfer",
  [KIND_EXIT]: "exit",
  [KIND_POLICY]: "policy",
  [KIND_FREEZE]: "freeze",
  [KIND_UNFREEZE]: "unfreeze",
  [KIND_CANCEL]: "cancel",
};

/** Every user transaction's text (SPEC section 8); a forced transaction carries the same. */
export function userText(rollup: Address, kind: UserKind, from: Address, to: Address, amount: bigint, nonce: bigint, ref: Hex = ZERO32): string {
  return [
    "exitgov:tx:v3",
    `rollup:${addr(rollup)}`,
    `kind:${KIND_NAMES[kind]}`,
    `from:${addr(from)}`,
    `to:${addr(to)}`,
    `amount:${dec(amount)}`,
    `nonce:${dec(nonce)}`,
    `ref:${b32(ref)}`,
  ].join("\n");
}

export function transferText(rollup: Address, from: Address, to: Address, amount: bigint, nonce: bigint, ref: Hex = ZERO32): string {
  return userText(rollup, KIND_TRANSFER, from, to, amount, nonce, ref);
}

export function exitText(rollup: Address, from: Address, to: Address, amount: bigint, nonce: bigint): string {
  return userText(rollup, KIND_EXIT, from, to, amount, nonce);
}

/** The owner's policy change: a new cap (0 for none) and guardian (zero for none). */
export function policyText(rollup: Address, from: Address, cap: bigint, guardian: Address, nonce: bigint): string {
  return userText(rollup, KIND_POLICY, from, guardian, cap, nonce);
}

/** A guardian's freeze, unfreeze or cancellation of the guarded account's waiting change. */
export function guardText(rollup: Address, kind: GuardKind, guardian: Address, account: Address, nonce: bigint): string {
  return userText(rollup, kind, guardian, account, 0n, nonce);
}

export function batchText(rollup: Address, h: BatchHeader): string {
  return [
    "exitgov:batch:v3",
    `rollup:${addr(rollup)}`,
    `index:${dec(h.index)}`,
    `prev:${b32(h.prevState)}`,
    `accounts:${b32(h.accountsRoot)}`,
    `supply:${dec(h.supply)}`,
    `exited:${dec(h.exited)}`,
    `transitions:${b32(h.transitionsRoot)}`,
    `txs:${dec(h.txCount)}`,
    `inbox:${dec(h.inboxStart)}..${dec(h.inboxEnd)}`,
    `time:${dec(h.time)}`,
    `data:${b32(h.dataHash)}`,
    `plain:${b32(h.plaintextHash)}`,
  ].join("\n");
}

export function attestText(rollup: Address, signer: Address, batchIndex: bigint, postState: Hex, dataHash: Hex): string {
  return [
    "exitgov:attest:v1",
    `rollup:${addr(rollup)}`,
    `signer:${addr(signer)}`,
    `batch:${dec(batchIndex)}`,
    `state:${b32(postState)}`,
    `data:${b32(dataHash)}`,
  ].join("\n");
}

export function alarmText(rollup: Address, watcher: Address, batchIndex: bigint, reason: number, seq: bigint): string {
  return [
    "exitgov:alarm:v1",
    `rollup:${addr(rollup)}`,
    `watcher:${addr(watcher)}`,
    `batch:${dec(batchIndex)}`,
    `reason:${dec(reason)}`,
    `seq:${dec(seq)}`,
  ].join("\n");
}

export function resumeText(rollup: Address, watcher: Address, freezeCount: bigint): string {
  return ["exitgov:resume:v1", `rollup:${addr(rollup)}`, `watcher:${addr(watcher)}`, `freeze:${dec(freezeCount)}`].join(
    "\n",
  );
}

export function vetoText(rollup: Address, watcher: Address, claimId: bigint): string {
  return ["exitgov:veto:v1", `rollup:${addr(rollup)}`, `watcher:${addr(watcher)}`, `claim:${dec(claimId)}`].join("\n");
}

/** Signed by an operator to become the active sequencer in the given era (SPEC section 17). */
export function takeoverText(rollup: Address, operator: Address, era: bigint): string {
  return ["exitgov:takeover:v1", `rollup:${addr(rollup)}`, `operator:${addr(operator)}`, `era:${dec(era)}`].join("\n");
}

/** Signed by a reader that cannot open a batch, to demand its data (SPEC section 12). */
export function demandText(rollup: Address, reader: Address, batchIndex: bigint, dataHash: Hex): string {
  return ["exitgov:demand:v1", `rollup:${addr(rollup)}`, `reader:${addr(reader)}`, `batch:${dec(batchIndex)}`, `data:${b32(dataHash)}`].join("\n");
}

/** Signed by an account to read its own data from the services; not checked on chain. */
export function signinText(rollup: Address, account: Address, expires: bigint): string {
  return ["exitgov:signin:v1", `rollup:${addr(rollup)}`, `account:${addr(account)}`, `expires:${dec(expires)}`].join("\n");
}

/** An operator's promise to include a transfer, backed by its bond (SPEC section 14). */
export function promiseText(
  rollup: Address,
  sequencer: Address,
  txHash: Hex,
  to: Address,
  amount: bigint,
  batchIndex: bigint,
  by: bigint,
): string {
  return [
    "exitgov:promise:v2",
    `rollup:${addr(rollup)}`,
    `sequencer:${addr(sequencer)}`,
    `tx:${b32(txHash)}`,
    `to:${addr(to)}`,
    `amount:${dec(amount)}`,
    `batch:${dec(batchIndex)}`,
    `by:${dec(by)}`,
  ].join("\n");
}
