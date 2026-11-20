import { randomBytes } from "node:crypto";
import { bytesToHex } from "viem";
import type { Hex } from "viem";
import {
  batchText,
  draftBatch,
  encodePlaintext,
  finishHeader,
  KIND_DEPOSIT,
  plaintextHash,
  signText,
  transferText,
  transitionLeaf,
  transitionsRoot,
} from "@exitgov/core";
import type { Address, BatchHeader, Rules } from "@exitgov/core";
import { read, write } from "./chain.js";
import { diana } from "./config.js";
import type { Deployment } from "./config.js";
import type { Actor } from "./keys.js";
import { BoundKeys, rebuildFromSaved, registryKemKey, sealBatch } from "./rollup.js";

/**
 * A staged attack with the real sequencer key: a genuine transfer from `from`, signed by `from`,
 * in a batch whose post root also credits the sequencer with `mint` wei it never deposited.
 * The batch is self-consistent, so only re-executing the transfer exposes it.
 */
export async function lyingBatch(d: Deployment, seq: Actor, from: Actor, to: Address, amount: bigint, mint: bigint) {
  const keys = new BoundKeys(d.rollup);
  const { state } = await rebuildFromSaved(d, keys);
  await keys.load([from.evm]);
  const rules: Rules = keys.rules();
  const index = (await read(d.rollup, "batchCount")) as bigint;
  const depositsStart = (await read(d.rollup, "headDepositsEnd")) as bigint;
  const nonce = state.get(from.evm).nonce;
  const tx = {
    kind: 2 as const,
    from: from.evm,
    to,
    amount,
    nonce,
    signature: signText(from.pq, diana.chainId, transferText(d.rollup, from.evm, to, amount, nonce)),
  };
  const salt = bytesToHex(randomBytes(32));
  const draft = draftBatch(state, rules, { index, depositsStart, deposits: [], txs: [tx], salt, maxTxs: 16 });
  if (draft.steps.length !== 1) throw new Error(`the transfer was not valid: ${draft.rejected[0]?.reason}`);

  const minted = state.clone();
  minted.applyDeposit({ kind: KIND_DEPOSIT, depositIndex: 0n, to: seq.evm, amount: mint });
  const steps = [{ ...draft.steps[0]!, post: minted.root() }];
  const plaintext = encodePlaintext(steps);
  const leaves = steps.map((s, i) => transitionLeaf(i, s.txHash, s.pre, s.post));
  const kemKeys = await Promise.all([...d.watchers, d.auditor].map(registryKemKey));
  const sealed = sealBatch(d.rollup, index, kemKeys, salt, plaintext);
  const header: BatchHeader = finishHeader(
    {
      ...draft,
      header: {
        ...draft.header,
        postRoot: minted.root(),
        transitionsRoot: transitionsRoot(leaves),
        plaintextHash: plaintextHash(salt, plaintext),
      },
    },
    sealed,
  );
  const signature = signText(seq.pq, diana.chainId, batchText(d.rollup, header));
  const receipt = await write(seq, d.rollup, "submitBatch", [header, bytesToHex(seq.pq.publicKey), signature, sealed]);
  return { index, receipt, honestRoot: draft.header.postRoot, claimedRoot: minted.root() };
}
