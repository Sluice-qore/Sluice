import { keccak256 } from "viem";
import { encodePlaintext, plaintextHash, transitionLeaf, transitionsRoot } from "./hashing.js";
import { InvalidTx, RollupState } from "./state.js";
import type { Rules } from "./state.js";
import type { BatchHeader, DepositTx, Hex, Step, UserTx } from "./types.js";

export interface DraftBatch {
  /** Header without dataHash, which depends on the sealed payload. */
  header: Omit<BatchHeader, "dataHash">;
  steps: Step[];
  leaves: Hex[];
  salt: Hex;
  plaintext: Hex;
  rejected: { tx: UserTx; reason: string }[];
}

/**
 * Applies the pending deposits, then every valid user transaction, to `state` (mutated).
 * Invalid transactions are left out and reported, as the sequencer must not include them.
 */
export function draftBatch(
  state: RollupState,
  rules: Rules,
  args: { index: bigint; depositsStart: bigint; deposits: DepositTx[]; txs: UserTx[]; salt: Hex; maxTxs: number },
): DraftBatch {
  const prevRoot = state.root();
  const steps: Step[] = [];
  const rejected: DraftBatch["rejected"] = [];
  args.deposits.forEach((d, i) => {
    if (d.depositIndex !== args.depositsStart + BigInt(i)) throw new Error("deposits out of order");
    steps.push(state.applyDeposit(d));
  });
  for (const tx of args.txs) {
    if (steps.length >= args.maxTxs) break;
    try {
      steps.push(state.applyUser(tx, rules));
    } catch (e) {
      if (!(e instanceof InvalidTx)) throw e;
      rejected.push({ tx, reason: e.message });
    }
  }
  if (steps.length === 0) throw new Error("nothing to batch");

  const leaves = steps.map((s, i) => transitionLeaf(i, s.txHash, s.pre, s.post));
  const plaintext = encodePlaintext(steps);
  return {
    header: {
      index: args.index,
      prevRoot,
      postRoot: state.root(),
      transitionsRoot: transitionsRoot(leaves),
      txCount: steps.length,
      depositsStart: args.depositsStart,
      depositsEnd: args.depositsStart + BigInt(args.deposits.length),
      plaintextHash: plaintextHash(args.salt, plaintext),
    },
    steps,
    leaves,
    salt: args.salt,
    plaintext,
    rejected,
  };
}

export function finishHeader(draft: DraftBatch, sealedPayload: Hex): BatchHeader {
  return { ...draft.header, dataHash: keccak256(sealedPayload) };
}
