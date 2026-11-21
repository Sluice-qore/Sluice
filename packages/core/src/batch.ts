import { keccak256 } from "viem";
import { encodePlaintext, plaintextHash, stepLeaf, transitionsRoot } from "./hashing.js";
import { InvalidTx, RollupState } from "./state.js";
import type { Rules } from "./state.js";
import type { BatchHeader, Hex, InboxEntry, Step, UserTx } from "./types.js";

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
 * Applies the given inbox entries, then every valid user transaction while there is room, to
 * `state` (mutated), at batch time `time`. Invalid transactions are left out and reported, as the
 * sequencer must not include them. `blind` gives each step a fresh random value, used only if the
 * step creates a leaf.
 */
export function draftBatch(
  state: RollupState,
  rules: Rules,
  args: {
    index: bigint;
    inboxStart: bigint;
    inbox: InboxEntry[];
    txs: UserTx[];
    salt: Hex;
    maxTxs: number;
    time: bigint;
    blind: () => Hex;
  },
): DraftBatch {
  if (args.inbox.length > args.maxTxs) throw new Error("more inbox entries than a batch holds");
  const prevState = state.digest();
  const steps: Step[] = [];
  const rejected: DraftBatch["rejected"] = [];
  args.inbox.forEach((e, i) => {
    if (e.index !== args.inboxStart + BigInt(i)) throw new Error("inbox entries out of order");
    steps.push(state.applyInbox(e, args.time, args.blind(), rules));
  });
  for (const tx of args.txs) {
    if (steps.length >= args.maxTxs) break;
    try {
      steps.push(state.applyUser(tx, args.time, args.blind(), rules));
    } catch (e) {
      if (!(e instanceof InvalidTx)) throw e;
      rejected.push({ tx, reason: e.message });
    }
  }
  if (steps.length === 0) throw new Error("nothing to batch");

  const leaves = steps.map((s, i) => stepLeaf(s, i));
  const plaintext = encodePlaintext(steps);
  const post = state.opening();
  return {
    header: {
      index: args.index,
      prevState,
      accountsRoot: post.accountsRoot,
      supply: post.supply,
      exited: post.exited,
      transitionsRoot: transitionsRoot(leaves),
      txCount: steps.length,
      inboxStart: args.inboxStart,
      inboxEnd: args.inboxStart + BigInt(args.inbox.length),
      time: args.time,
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
