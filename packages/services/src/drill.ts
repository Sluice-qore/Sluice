import { randomBytes } from "node:crypto";
import { bytesToHex } from "viem";
import {
  batchText,
  draftBatch,
  encodePlaintext,
  exitText,
  finishHeader,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_TRANSFER,
  plaintextHash,
  signText,
  stepLeaf,
  transferText,
  transitionsRoot,
  ZERO_ADDRESS,
} from "@exitgov/core";
import type { Address, UserTx } from "@exitgov/core";
import { read, write } from "./chain.js";
import { diana } from "./config.js";
import type { Deployment } from "./config.js";
import type { Actor } from "./keys.js";
import { BoundKeys, rebuildFromSaved, registryKemKey, sealBatch } from "./rollup.js";

const MINT = 3n * 10n ** 18n;

/**
 * A staged attack with the real sequencer key. "mint": a genuine transfer from `from`, in a batch
 * whose accounts root also credits the sequencer with `mint` wei; the totals still balance, so the
 * contract accepts it. "redirect": a genuine exit from `from` to `to`, whose payout the batch sends
 * to the sequencer instead. Each batch is self-consistent, so only re-executing it exposes it.
 * "books": the mint again, with the supply raised to match, so the totals no longer equal what
 * was deposited; the contract refuses it on submission, and nothing is sent.
 * Stop the sequencer service first: both would submit the next batch.
 */
export async function lyingBatch(d: Deployment, seq: Actor, from: Actor, kind: "mint" | "redirect" | "books", to: Address, amount: bigint) {
  const keys = await BoundKeys.for(d.rollup);
  const { state } = await rebuildFromSaved(d, keys);
  await keys.load([from.evm]);
  const index = (await read(d.rollup, "batchCount")) as bigint;
  const inboxStart = (await read(d.rollup, "headInboxEnd")) as bigint;
  const nonce = state.get(from.evm).nonce;
  const txKind = kind === "redirect" ? KIND_EXIT : KIND_TRANSFER;
  const text = (kind === "redirect" ? exitText : transferText)(d.rollup, from.evm, to, amount, nonce);
  const tx: UserTx = { kind: txKind, from: from.evm, to, amount, nonce, signature: signText(from.pq, diana.chainId, text) };
  const salt = bytesToHex(randomBytes(32));
  const draft = draftBatch(state, keys.rules(), { index, inboxStart, inbox: [], txs: [tx], salt, maxTxs: 16 });
  if (draft.steps.length !== 1) throw new Error(`the transaction was not valid: ${draft.rejected[0]?.reason}`);

  const honest = draft.steps[0]!;
  let step = honest;
  if (kind === "redirect") {
    step = { ...honest, payTo: seq.evm };
  } else {
    const minted = state.clone();
    minted.applyInbox({ kind: KIND_DEPOSIT, index: 0n, account: seq.evm, to: ZERO_ADDRESS, amount: MINT, nonce: 0n, time: 0n });
    const supply = kind === "books" ? honest.post.supply + MINT : honest.post.supply;
    step = { ...honest, post: { ...honest.post, accountsRoot: minted.opening().accountsRoot, supply } };
  }
  const plaintext = encodePlaintext([step]);
  const kemKeys = await Promise.all([...d.watchers, d.auditor].map(registryKemKey));
  const sealed = sealBatch(d.rollup, index, kemKeys, salt, plaintext);
  const header = finishHeader(
    {
      ...draft,
      header: { ...draft.header, ...step.post, transitionsRoot: transitionsRoot([stepLeaf(step, 0)]), plaintextHash: plaintextHash(salt, plaintext) },
    },
    sealed,
  );
  const signature = signText(seq.pq, diana.chainId, batchText(d.rollup, header));
  const receipt = await write(seq, d.rollup, "submitBatch", [header, bytesToHex(seq.pq.publicKey), signature, sealed]);
  return { index, receipt, honest, lie: step };
}
