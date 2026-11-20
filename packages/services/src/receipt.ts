import { decodeFunctionData, hexToBytes, keccak256 } from "viem";
import type { Hex } from "viem";
import { accountLeaf, batchText, stateRootFrom, verifyText } from "@exitgov/core";
import type { AccountProof, Address, BatchHeader } from "@exitgov/core";
import { exitGovernorAbi } from "./artifact.js";
import { publicClient, read } from "./chain.js";
import { diana } from "./config.js";
import type { Deployment } from "./config.js";
import { submittedBatches } from "./rollup.js";

export interface Receipt {
  version: "exitgov-receipt-v1";
  chainId: string;
  evmChainId: number;
  rollup: Address;
  batch: BatchHeader & { submitTx: Hex; block: bigint };
  sequencer: { address: Address; pubkey: Hex; signature: Hex };
  account: AccountProof;
}

/** Assembles a receipt from the chain (header, key, signature) and a state proof. */
export async function buildReceipt(d: Deployment, b: bigint, proof: AccountProof): Promise<Receipt> {
  const live = (await submittedBatches(d.rollup, BigInt(d.deployBlock))).filter((x) => x.header.index === b).at(-1);
  if (!live) throw new Error(`batch ${b} was never submitted`);
  const tx = await publicClient.getTransaction({ hash: live.txHash });
  const [, pubkey, signature] = decodeFunctionData({ abi: exitGovernorAbi, data: tx.input }).args as readonly [unknown, Hex, Hex];
  return {
    version: "exitgov-receipt-v1",
    chainId: diana.chainId,
    evmChainId: diana.evmChainId,
    rollup: d.rollup,
    batch: { ...live.header, submitTx: live.txHash, block: live.block },
    sequencer: { address: d.sequencer, pubkey, signature },
    account: proof,
  };
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Re-checks a receipt. The signature and the state proof are checked offline; the chain is
 * asked only whether the batch is live, unchanged and final, and which key the contract bound.
 */
export async function verifyReceipt(r: Receipt): Promise<Check[]> {
  const out: Check[] = [];
  const h = r.batch;

  const sigOk = verifyText(hexToBytes(r.sequencer.pubkey), r.chainId, batchText(r.rollup, h), r.sequencer.signature);
  out.push({ name: "ML-DSA-87 signature over the batch text", ok: sigOk, detail: "checked offline with @noble/post-quantum" });

  const bound = (await read(r.rollup, "keyHash", [r.sequencer.address])) as Hex;
  const sequencer = ((await read(r.rollup, "sequencer")) as Address).toLowerCase();
  out.push({
    name: "key is the sequencer's bound key",
    ok: bound === keccak256(r.sequencer.pubkey) && sequencer === r.sequencer.address.toLowerCase(),
    detail: `contract keyHash ${bound}`,
  });

  const count = (await read(r.rollup, "batchCount")) as bigint;
  let live = false;
  if (h.index < count) {
    const b = (await read(r.rollup, "getBatch", [h.index])) as {
      postRoot: Hex;
      transitionsRoot: Hex;
      dataHash: Hex;
      plaintextHash: Hex;
      prevRoot: Hex;
    };
    live = b.postRoot === h.postRoot && b.transitionsRoot === h.transitionsRoot && b.dataHash === h.dataHash && b.plaintextHash === h.plaintextHash && b.prevRoot === h.prevRoot;
  }
  out.push({ name: "batch is live and unchanged on chain", ok: live, detail: `batch ${h.index} of ${count}` });

  const final = live && ((await read(r.rollup, "isFinal", [h.index])) as boolean);
  out.push({ name: "batch is final", ok: final, detail: final ? "challenge window over" : "refused: still challengeable" });

  const a = r.account;
  const root = stateRootFrom(a.account, accountLeaf(a.account, BigInt(a.balance), BigInt(a.nonce), BigInt(a.exitTotal)), a.siblings);
  out.push({
    name: "account state proves against the post root",
    ok: root === h.postRoot,
    detail: `balance ${a.balance}, nonce ${a.nonce}, exit total ${a.exitTotal}`,
  });
  return out;
}
