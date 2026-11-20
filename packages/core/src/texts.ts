import type { Address, BatchHeader, Hex } from "./types.js";

// The exact texts the contracts rebuild and check (SPEC.md sections 4, 7 to 9, 14 and 17).

const addr = (a: Address) => a.toLowerCase();
const b32 = (x: Hex) => x.toLowerCase();
const dec = (v: bigint | number) => BigInt(v).toString(10);

export function signingPrefix(chainId: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(chainId)) throw new Error(`bad chain id: ${chainId}`);
  return `qorechain-msg-v1|${chainId}|`;
}

function userTx(kind: string, rollup: Address, from: Address, to: Address, amount: bigint, nonce: bigint): string {
  return [
    "exitgov:tx:v2",
    `rollup:${addr(rollup)}`,
    `kind:${kind}`,
    `from:${addr(from)}`,
    `to:${addr(to)}`,
    `amount:${dec(amount)}`,
    `nonce:${dec(nonce)}`,
  ].join("\n");
}

export function transferText(rollup: Address, from: Address, to: Address, amount: bigint, nonce: bigint): string {
  return userTx("transfer", rollup, from, to, amount, nonce);
}

/** Also the text a forced exit carries. */
export function exitText(rollup: Address, from: Address, to: Address, amount: bigint, nonce: bigint): string {
  return userTx("exit", rollup, from, to, amount, nonce);
}

export function batchText(rollup: Address, h: BatchHeader): string {
  return [
    "exitgov:batch:v2",
    `rollup:${addr(rollup)}`,
    `index:${dec(h.index)}`,
    `prev:${b32(h.prevState)}`,
    `accounts:${b32(h.accountsRoot)}`,
    `supply:${dec(h.supply)}`,
    `exited:${dec(h.exited)}`,
    `transitions:${b32(h.transitionsRoot)}`,
    `txs:${dec(h.txCount)}`,
    `inbox:${dec(h.inboxStart)}..${dec(h.inboxEnd)}`,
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

/** Signed by an account to read its own data from the services; not checked on chain. */
export function signinText(rollup: Address, account: Address, expires: bigint): string {
  return ["exitgov:signin:v1", `rollup:${addr(rollup)}`, `account:${addr(account)}`, `expires:${dec(expires)}`].join("\n");
}
