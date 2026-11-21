import { StargateClient } from "@cosmjs/stargate";
import {
  buildRegisterPqcKeyMsg,
  EthNativeSigner,
  fetchEvmWindow,
  msg,
  openEvmWindowMsg,
  signProofOfPossession,
} from "@qorechain/sdk";
import type { EncodeObject } from "@cosmjs/proto-signing";
import { hexToBytes } from "viem";
import { diana } from "./config.js";
import type { Actor } from "./keys.js";

async function rest<T>(path: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${diana.rest}${path}`);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

export async function balanceUqor(actor: Actor): Promise<bigint> {
  const { body } = await rest<{ balance?: { amount: string } }>(
    `/cosmos/bank/v1beta1/balances/${actor.cosmos}/by_denom?denom=uqor`,
  );
  return BigInt(body.balance?.amount ?? "0");
}

async function accountSequence(actor: Actor): Promise<{ accountNumber: bigint; sequence: bigint }> {
  const { status, body } = await rest<{ account?: Record<string, any> }>(`/cosmos/auth/v1beta1/accounts/${actor.cosmos}`);
  if (status === 404 || !body.account) throw new Error(`${actor.name} (${actor.cosmos}) has no account yet: fund it first`);
  const base = body.account.base_account ?? body.account;
  return { accountNumber: BigInt(base.account_number), sequence: BigInt(base.sequence ?? 0) };
}

export async function pqcStatus(actor: Actor): Promise<{ registered: boolean; matches: boolean; proven: boolean }> {
  const { body } = await rest<{ found?: boolean; account?: { public_key?: string; possession_proven?: boolean } }>(
    `/qorechain/pqc/v1/account/${actor.cosmos}`,
  );
  if (!body.found || !body.account?.public_key) return { registered: false, matches: false, proven: false };
  const onChain = Buffer.from(body.account.public_key, "base64");
  return {
    registered: true,
    matches: onChain.equals(Buffer.from(actor.pq.publicKey)),
    proven: body.account.possession_proven === true,
  };
}

export async function bankSend(from: Actor, toCosmos: string, uqor: bigint): Promise<string> {
  const m = {
    typeUrl: "/cosmos.bank.v1beta1.MsgSend",
    value: { fromAddress: from.cosmos, toAddress: toCosmos, amount: [{ denom: "uqor", amount: uqor.toString() }] },
  };
  return send(from, [m], 700_000n, "hybrid");
}

export async function kemRegistered(actor: Actor): Promise<boolean> {
  const { body } = await rest<{ found?: boolean }>(`/qorechain/pqc/v1/kem/${actor.cosmos}`);
  return body.found === true;
}

export async function windowLive(actor: Actor): Promise<boolean> {
  const w = await fetchEvmWindow({ rest: diana.rest, address: actor.cosmos });
  return Boolean((w as { live?: boolean }).live);
}

async function send(actor: Actor, messages: EncodeObject[], gas: bigint, mode: "hybrid" | "classical") {
  const transport = await StargateClient.connect(diana.rpc);
  try {
    const signer = new EthNativeSigner(actor.unified, { rest: diana.rest, signMode: mode });
    const seq = await accountSequence(actor);
    // The network's floor is 0.1 uqor per gas; pay a little above it.
    const fee = { amount: [{ denom: "uqor", amount: ((gas * 15n) / 100n).toString() }], gas: gas.toString() };
    const res = await signer.signAndBroadcast(transport, { chainId: diana.chainId, ...seq, messages, fee });
    if (res.code !== 0) throw new Error(`tx ${res.transactionHash} failed with code ${res.code}: ${res.rawLog ?? ""}`);
    return res.transactionHash;
  } finally {
    transport.disconnect();
  }
}

/** Registers the actor's ML-DSA-87 key with a proof of possession. The bootstrap tx is classical. */
export async function registerPqcKey(actor: Actor): Promise<string> {
  const proofOfPossession = signProofOfPossession({
    chainId: diana.chainId,
    account: actor.cosmos,
    algorithmId: 1,
    keypair: actor.pq,
  });
  const m = buildRegisterPqcKeyMsg(actor.cosmos, {
    pqcKeypair: actor.unified.pqc,
    ecdsaPubkey: hexToBytes(actor.publicKey),
    proofOfPossession,
  });
  return send(actor, [m], 900_000n, "classical");
}

export async function registerKemKey(actor: Actor): Promise<string> {
  const m = msg.pqc.registerKemKey({ sender: actor.cosmos, publicKey: actor.seal.mlkemPublicKey });
  return send(actor, [m], 1_200_000n, "hybrid");
}

/** Opens an EVM window for the actor's own transactions, narrowed to `targets` when given. */
export async function openWindow(actor: Actor, maxValueUqor: bigint, targets: readonly string[] = []): Promise<string> {
  const m = openEvmWindowMsg({
    sender: actor.cosmos,
    blocks: 17_280,
    maxTxs: 1_000,
    maxValue: maxValueUqor.toString(),
    allowedTargets: [...targets],
  });
  return send(actor, [m], 1_000_000n, "hybrid");
}

/**
 * For the long-running services, whose keys are hot anyway: opens a fresh window, narrowed to
 * `targets`, when the current one is closed, narrowed differently, close to expiry, or down to a
 * quarter of its value. Opening replaces the old window.
 */
export async function ensureWindow(actor: Actor, maxValueUqor: bigint, targets: readonly string[]): Promise<string | null> {
  const w = await fetchEvmWindow({ rest: diana.rest, address: actor.cosmos });
  const same =
    w.allowedTargets.length === targets.length && targets.every((t) => w.allowedTargets.some((x) => x.toLowerCase() === t.toLowerCase()));
  if (w.live && same && w.remainingValue * 4n >= maxValueUqor && w.remainingBlocks > 600n && w.remainingTxs > 0n) return null;
  return openWindow(actor, maxValueUqor, targets);
}

/** The value cap of every service's EVM window. Services send no value, but one account's services share a window. */
export const WINDOW_UQOR = 20_000_000n;

/**
 * Sends a service's transactions one at a time, each inside a live window. Two in flight would
 * read the same nonce, and opening a window advances it.
 */
export function txQueue(actor: Actor, maxValueUqor: bigint, targets: readonly string[], log: (msg: string) => void) {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = last.then(async () => {
      const opened = await ensureWindow(actor, maxValueUqor, targets);
      if (opened) log(`EVM window opened: up to ${maxValueUqor / 1_000_000n} QOR, calls to ${targets.join(", ")} only: ${opened}`);
      return fn();
    });
    last = run.catch(() => undefined);
    return run;
  };
}
