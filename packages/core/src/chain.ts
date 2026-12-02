import { decodeFunctionData, formatEther, hexToBytes, keccak256, parseEventLogs } from "viem";
import type { PublicClient } from "viem";
import { exitGovernorAbi } from "./abi.js";
import type { Opening } from "./fraud.js";
import { headerState } from "./fraud.js";
import { accountLeaf, accountsRootFrom, policyHash, referenceHash, stateDigest, transitionLeaf, transitionsRootFrom, userTxHash } from "./hashing.js";
import { verifyText } from "./mldsa.js";
import { batchText, transferText } from "./texts.js";
import type { AccountProof, Address, BatchHeader, Hex } from "./types.js";

// Chain reads shared by the services (Node) and the web page (browser). Only the public EVM
// RPC is used: it allows browser calls, unlike QoreChain's REST API.

/** The public RPC refuses eth_getLogs over more than 10,000 blocks, so ask in chunks, four at a time. */
export async function getLogsChunked(client: PublicClient, address: Address, fromBlock: bigint, toBlock: bigint, parallel = 4) {
  const ranges: [bigint, bigint][] = [];
  for (let start = fromBlock; start <= toBlock; start += 10_000n) ranges.push([start, start + 9_999n < toBlock ? start + 9_999n : toBlock]);
  const logs = [];
  for (let i = 0; i < ranges.length; i += parallel) {
    const parts = await Promise.all(ranges.slice(i, i + parallel).map(([from, to]) => client.getLogs({ address, fromBlock: from, toBlock: to })));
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
  const logs = await getLogsChunked(client, rollup, fromBlock, await client.getBlockNumber({ cacheTime: 0 }));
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

/** A transfer as its payer signed it, with the reference text whose hash it carries (SPEC section 18). */
export interface Payment {
  opening: Opening;
  from: Address;
  to: Address;
  amount: bigint;
  nonce: bigint;
  reference: string;
  signature: Hex;
  pubkey: Hex;
}

/**
 * A receipt (SPEC section 18): a signed batch header plus an account's leaf (its balance and
 * rules in that batch), a transition opening (a payout the batch records), or a signed transfer
 * and its opening (a proof of payment).
 */
export type Receipt = {
  version: "exitgov-receipt-v4";
  chainId: string;
  evmChainId: number;
  rollup: Address;
  batch: BatchHeader & { submitTx: Hex; block: bigint };
  sequencer: { address: Address; pubkey: Hex; signature: Hex };
} & ({ kind: "account"; account: AccountProof } | { kind: "payout"; payout: Opening } | { kind: "payment"; payment: Payment });

/** Receipts are JSON with bigints written as "123n", the way the services write their state. */
export const receiptJson = (r: Receipt) => JSON.stringify(r, (_, x) => (typeof x === "bigint" ? `${x}n` : x), 2);

export const readReceipt = (text: string) =>
  JSON.parse(text, (_, x) => (typeof x === "string" && /^\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x)) as Receipt;

export async function buildReceipt(
  client: PublicClient,
  args: { rollup: Address; chainId: string; deployBlock: bigint; batch: bigint } & (
    | { account: AccountProof }
    | { payout: Opening }
    | { payment: Payment }
  ),
): Promise<Receipt> {
  const live = (await submittedBatches(client, args.rollup, args.deployBlock)).filter((x) => x.header.index === args.batch).at(-1);
  if (!live) throw new Error(`batch ${args.batch} was never submitted`);
  const batch = await client.readContract({ address: args.rollup, abi: exitGovernorAbi, functionName: "getBatch", args: [args.batch] });
  const base = {
    version: "exitgov-receipt-v4" as const,
    chainId: args.chainId,
    evmChainId: await client.getChainId(),
    rollup: args.rollup,
    batch: { ...live.header, submitTx: live.txHash, block: live.block },
    sequencer: { address: batch.signer.toLowerCase() as Address, pubkey: live.pubkey, signature: live.signature },
  };
  if ("account" in args) return { ...base, kind: "account", account: args.account };
  if ("payout" in args) return { ...base, kind: "payout", payout: args.payout };
  return { ...base, kind: "payment", payment: args.payment };
}

export interface Check {
  id: "signature" | "key" | "live" | "final" | "proof" | "payer";
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Re-checks a receipt. The ML-DSA-87 signature and the proof are checked locally; the chain is
 * asked only which key the contract bound and whether the batch is live, unchanged and final.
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

  const [bound, count, evmChainId] = (await Promise.all([read("keyHash", [r.sequencer.address]), read("batchCount"), client.getChainId()])) as [
    Hex,
    bigint,
    number,
  ];
  const b =
    BigInt(h.index) < count ? await client.readContract({ address: r.rollup, abi: exitGovernorAbi, functionName: "getBatch", args: [BigInt(h.index)] }) : null;
  const sameChain = evmChainId === Number(r.evmChainId);
  out.push({
    id: "key",
    name: "the key is the bound key of the operator that signed the batch",
    ok: sameChain && bound === keccak256(r.sequencer.pubkey) && b !== null && b.signer.toLowerCase() === r.sequencer.address.toLowerCase(),
    detail: sameChain ? `${r.sequencer.address}, contract keyHash ${bound.slice(0, 18)}…` : `the receipt is for EVM chain ${r.evmChainId}, but this RPC serves ${evmChainId}`,
  });

  const live =
    b !== null &&
    b.postState === stateDigest(headerState(h)) &&
    b.transitionsRoot === h.transitionsRoot &&
    b.dataHash === h.dataHash &&
    b.plaintextHash === h.plaintextHash;
  out.push({ id: "live", name: "the batch is live and unchanged on chain", ok: live, detail: `batch ${h.index}; the chain holds ${count}` });

  // Only a final batch a second bonded operator vouched for is settled: the hatch drops one nobody
  // vouched for, and a lie in it is rejected however old (SPEC section 11).
  const [final, attested] = live ? ((await Promise.all([read("isFinal", [BigInt(h.index)]), read("attestedCount")])) as [boolean, bigint]) : [false, 0n];
  const vouched = BigInt(h.index) < attested;
  out.push({
    id: "final",
    name: "the batch is settled: final, and vouched for by a second bonded operator",
    ok: final && vouched,
    detail: !live ? "not live" : !vouched ? "nobody has vouched for it yet, so it can still be dropped" : final ? `challenge window over; vouched by ${b!.attester}` : "vouched for, still challengeable",
  });

  const openingOk = (o: Opening) =>
    o.index < h.txCount &&
    transitionsRootFrom(
      transitionLeaf(o.index, o.txHash, o.preState, o.postState, o.payTo, BigInt(o.payAmount), o.blind),
      o.index,
      o.proof,
    ) === h.transitionsRoot;

  if (r.kind === "account") {
    const a = r.account;
    const leaf = accountLeaf(a.account, BigInt(a.balance), BigInt(a.nonce), a.blind, policyHash(a.policy));
    const cap = BigInt(a.policy.cap);
    out.push({
      id: "proof",
      name: "the account's state proves against the batch",
      ok: accountsRootFrom(a.account, leaf, a.siblings) === h.accountsRoot,
      detail: `balance ${formatEther(BigInt(a.balance))} QOR, nonce ${a.nonce}${cap > 0n ? `, cap ${formatEther(cap)} QOR an hour` : ""}${a.policy.frozen ? ", frozen" : ""}`,
    });
  } else if (r.kind === "payout") {
    const p = r.payout;
    out.push({
      id: "proof",
      name: "the payout is a transition of the batch",
      ok: BigInt(p.payAmount) > 0n && openingOk(p),
      detail: `${formatEther(BigInt(p.payAmount))} QOR to ${p.payTo}, transition ${p.index}`,
    });
  } else {
    const p = r.payment;
    const ref = referenceHash(p.reference);
    const text = transferText(r.rollup, p.from, p.to, BigInt(p.amount), BigInt(p.nonce), ref);
    const payerBound = (await read("keyHash", [p.from])) as Hex;
    out.push({
      id: "payer",
      name: "the payer signed this payment with its bound ML-DSA-87 key",
      ok: verifyText(hexToBytes(p.pubkey), r.chainId, text, p.signature) && payerBound === keccak256(p.pubkey),
      detail: `${p.from} pays ${formatEther(BigInt(p.amount))} QOR to ${p.to} for "${p.reference}"`,
    });
    out.push({
      id: "proof",
      name: "the payment is a transition of the batch",
      ok: p.opening.txHash === userTxHash(text, p.signature) && openingOk(p.opening),
      detail: `transition ${p.opening.index}`,
    });
  }
  return out;
}
