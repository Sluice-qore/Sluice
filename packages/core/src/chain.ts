import { decodeFunctionData, formatEther, hexToBytes, keccak256, parseEventLogs } from "viem";
import type { PublicClient } from "viem";
import { exitGovernorAbi } from "./abi.js";
import { accountLeaf, stateRootFrom } from "./hashing.js";
import { verifyText } from "./mldsa.js";
import { batchText } from "./texts.js";
import type { AccountProof, Address, BatchHeader, Hex } from "./types.js";

// Chain reads shared by the services (Node) and the web page (browser). Only the public EVM
// RPC is used: it allows browser calls, unlike QoreChain's REST API.

/** The public RPC refuses eth_getLogs over more than 10,000 blocks, so ask in chunks, four at a time. */
export async function getLogsChunked(client: PublicClient, address: Address, fromBlock: bigint, toBlock: bigint) {
  const ranges: [bigint, bigint][] = [];
  for (let start = fromBlock; start <= toBlock; start += 10_000n) ranges.push([start, start + 9_999n < toBlock ? start + 9_999n : toBlock]);
  const logs = [];
  for (let i = 0; i < ranges.length; i += 4) {
    const parts = await Promise.all(ranges.slice(i, i + 4).map(([from, to]) => client.getLogs({ address, fromBlock: from, toBlock: to })));
    for (const part of parts) logs.push(...part);
  }
  return logs;
}

export interface SubmittedBatch {
  header: BatchHeader;
  sealedPayload: Hex;
  pubkey: Hex;
  signature: Hex;
  txHash: Hex;
  block: bigint;
}

/** Every submitBatch call from `fromBlock` on, in order, decoded from its calldata. */
export async function submittedBatches(client: PublicClient, rollup: Address, fromBlock: bigint): Promise<SubmittedBatch[]> {
  const logs = await getLogsChunked(client, rollup, fromBlock, await client.getBlockNumber());
  const events = parseEventLogs({ abi: exitGovernorAbi, logs, eventName: "BatchSubmitted" });
  const out: SubmittedBatch[] = [];
  for (const ev of events) {
    const tx = await client.getTransaction({ hash: ev.transactionHash });
    const call = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input });
    if (call.functionName !== "submitBatch") continue;
    const [h, pubkey, signature, sealedPayload] = call.args;
    out.push({ header: { ...h, txCount: Number(h.txCount) }, sealedPayload, pubkey, signature, txHash: ev.transactionHash, block: ev.blockNumber });
  }
  return out;
}

export interface Receipt {
  version: "exitgov-receipt-v1";
  chainId: string;
  evmChainId: number;
  rollup: Address;
  batch: BatchHeader & { submitTx: Hex; block: bigint };
  sequencer: { address: Address; pubkey: Hex; signature: Hex };
  account: AccountProof;
}

/** Receipts are JSON with bigints written as "123n", the way the services write their state. */
export const receiptJson = (r: Receipt) => JSON.stringify(r, (_, x) => (typeof x === "bigint" ? `${x}n` : x), 2);

export const readReceipt = (text: string) =>
  JSON.parse(text, (_, x) => (typeof x === "string" && /^\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x)) as Receipt;

export async function buildReceipt(
  client: PublicClient,
  args: { rollup: Address; chainId: string; deployBlock: bigint; batch: bigint; proof: AccountProof },
): Promise<Receipt> {
  const live = (await submittedBatches(client, args.rollup, args.deployBlock)).filter((x) => x.header.index === args.batch).at(-1);
  if (!live) throw new Error(`batch ${args.batch} was never submitted`);
  const sequencer = (await client.readContract({ address: args.rollup, abi: exitGovernorAbi, functionName: "sequencer" })) as Address;
  return {
    version: "exitgov-receipt-v1",
    chainId: args.chainId,
    evmChainId: await client.getChainId(),
    rollup: args.rollup,
    batch: { ...live.header, submitTx: live.txHash, block: live.block },
    sequencer: { address: sequencer.toLowerCase() as Address, pubkey: live.pubkey, signature: live.signature },
    account: args.proof,
  };
}

export interface Check {
  id: "signature" | "key" | "live" | "final" | "proof";
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Re-checks a receipt. The ML-DSA-87 signature and the state proof are checked locally; the
 * chain is asked only which key the contract bound and whether the batch is live, unchanged
 * and final.
 */
export async function verifyReceipt(client: PublicClient, r: Receipt): Promise<Check[]> {
  const read = (functionName: string, args: unknown[] = []) =>
    client.readContract({ address: r.rollup, abi: exitGovernorAbi, functionName, args } as never) as Promise<unknown>;
  const h = r.batch;
  const out: Check[] = [];

  out.push({
    id: "signature",
    name: "ML-DSA-87 signature over the batch text",
    ok: verifyText(hexToBytes(r.sequencer.pubkey), r.chainId, batchText(r.rollup, h), r.sequencer.signature),
    detail: "checked locally with @noble/post-quantum",
  });

  const [bound, sequencer, count, evmChainId] = (await Promise.all([
    read("keyHash", [r.sequencer.address]),
    read("sequencer"),
    read("batchCount"),
    client.getChainId(),
  ])) as [Hex, Address, bigint, number];
  const sameChain = evmChainId === Number(r.evmChainId);
  out.push({
    id: "key",
    name: "the key is the sequencer's bound key",
    ok: sameChain && bound === keccak256(r.sequencer.pubkey) && sequencer.toLowerCase() === r.sequencer.address.toLowerCase(),
    detail: sameChain ? `contract keyHash ${bound.slice(0, 18)}…` : `the receipt is for EVM chain ${r.evmChainId}, but this RPC serves ${evmChainId}`,
  });

  let live = false;
  if (BigInt(h.index) < count) {
    const b = (await read("getBatch", [BigInt(h.index)])) as Record<string, Hex>;
    live = b.prevRoot === h.prevRoot && b.postRoot === h.postRoot && b.transitionsRoot === h.transitionsRoot && b.dataHash === h.dataHash && b.plaintextHash === h.plaintextHash;
  }
  out.push({ id: "live", name: "the batch is live and unchanged on chain", ok: live, detail: `batch ${h.index}; the chain holds ${count}` });

  const final = live && ((await read("isFinal", [BigInt(h.index)])) as boolean);
  out.push({ id: "final", name: "the batch is final", ok: final, detail: final ? "challenge window over" : live ? "still challengeable" : "not live" });

  const a = r.account;
  const root = stateRootFrom(a.account, accountLeaf(a.account, BigInt(a.balance), BigInt(a.nonce), BigInt(a.exitTotal)), a.siblings);
  out.push({
    id: "proof",
    name: "the account state proves against the post root",
    ok: root === h.postRoot,
    detail: `balance ${formatEther(BigInt(a.balance))} QOR, nonce ${a.nonce}, exit total ${formatEther(BigInt(a.exitTotal))} QOR`,
  });
  return out;
}
