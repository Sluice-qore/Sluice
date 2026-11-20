import type { Address, BatchHeader, Hex } from "./types.js";

// The exact texts the contract rebuilds and checks (SPEC.md sections 4, 6, 7, 12).

const addr = (a: Address) => a.toLowerCase();
const b32 = (x: Hex) => x.toLowerCase();
const dec = (v: bigint | number) => BigInt(v).toString(10);

export function signingPrefix(chainId: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(chainId)) throw new Error(`bad chain id: ${chainId}`);
  return `qorechain-msg-v1|${chainId}|`;
}

export function transferText(rollup: Address, from: Address, to: Address, amount: bigint, nonce: bigint): string {
  return [
    "exitgov:tx:v1",
    `rollup:${addr(rollup)}`,
    "kind:transfer",
    `from:${addr(from)}`,
    `to:${addr(to)}`,
    `amount:${dec(amount)}`,
    `nonce:${dec(nonce)}`,
  ].join("\n");
}

export function exitText(rollup: Address, from: Address, amount: bigint, nonce: bigint): string {
  return [
    "exitgov:tx:v1",
    `rollup:${addr(rollup)}`,
    "kind:exit",
    `from:${addr(from)}`,
    `amount:${dec(amount)}`,
    `nonce:${dec(nonce)}`,
  ].join("\n");
}

export function batchText(rollup: Address, h: BatchHeader): string {
  return [
    "exitgov:batch:v1",
    `rollup:${addr(rollup)}`,
    `index:${dec(h.index)}`,
    `prev:${b32(h.prevRoot)}`,
    `post:${b32(h.postRoot)}`,
    `transitions:${b32(h.transitionsRoot)}`,
    `txs:${dec(h.txCount)}`,
    `deposits:${dec(h.depositsStart)}..${dec(h.depositsEnd)}`,
    `data:${b32(h.dataHash)}`,
    `plain:${b32(h.plaintextHash)}`,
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
