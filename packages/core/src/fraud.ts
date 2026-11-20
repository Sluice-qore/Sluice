import { bytesToHex, decodeAbiParameters } from "viem";
import {
  bodyOf,
  inboxTxHash,
  plainTransitionAbi,
  plaintextHash,
  stateDigest,
  transitionLeaf,
  transitionProof,
  transitionsRoot,
  txText,
  userTxHash,
  userTxOf,
} from "./hashing.js";
import { invalidReason, RollupState } from "./state.js";
import type { Rules } from "./state.js";
import { KIND_DEPOSIT, KIND_FORCED_EXIT } from "./types.js";
import type { AccountProof, Address, BatchHeader, Hex, InboxEntry, StateOpening, Step, TxBody } from "./types.js";

export const LINK_START = 1;
export const LINK_END = 2;
export const LINK_GAP = 3;

export interface Opening {
  index: number;
  txHash: Hex;
  preState: Hex;
  postState: Hex;
  payTo: Address;
  payAmount: bigint;
  proof: Hex[];
}

export interface PlainEntry extends TxBody {
  accountsRoot: Hex;
  supply: bigint;
  exited: bigint;
  payTo: Address;
  payAmount: bigint;
}

/** What the watcher should do about a batch. Each challenge maps to one contract call. */
export type Verdict =
  | { kind: "ok"; next: RollupState; payouts: Opening[] }
  | { kind: "unavailable"; reason: string }
  | { kind: "challengeData"; salt: Hex; plaintext: Hex; reason: string }
  | { kind: "challengeLink"; link: number; x: Opening; y: Opening; reason: string }
  | {
      kind: "challengeTransition";
      opening: Opening;
      pre: StateOpening;
      post: StateOpening;
      body: TxBody;
      first: AccountProof;
      second: AccountProof;
      pubkey: Hex;
      reason: string;
    };

export function decodePlaintext(plaintext: Hex): PlainEntry[] | null {
  try {
    return [...decodeAbiParameters([plainTransitionAbi], plaintext)[0]];
  } catch {
    return null;
  }
}

export function headerState(h: BatchHeader): StateOpening {
  return { accountsRoot: h.accountsRoot, supply: h.supply, exited: h.exited };
}

const same = (s: StateOpening, e: PlainEntry) =>
  s.accountsRoot === e.accountsRoot && s.supply === e.supply && s.exited === e.exited;
const samePayout = (step: Step, e: PlainEntry) =>
  step.payTo.toLowerCase() === e.payTo.toLowerCase() && step.payAmount === e.payAmount;

/**
 * Re-checks a batch against the trusted state at its prevState and returns the cheapest
 * provable fault, or the state after the batch with the payouts it records.
 */
export function checkBatch(args: {
  state: RollupState;
  rules: Rules;
  header: BatchHeader;
  salt: Hex;
  plaintext: Hex;
  inbox(index: bigint): InboxEntry | undefined;
}): Verdict {
  const { header, rules, salt, plaintext } = args;
  if (plaintextHash(salt, plaintext) !== header.plaintextHash) {
    return { kind: "unavailable", reason: "sealed data does not match the plaintext commitment" };
  }

  const entries = decodePlaintext(plaintext);
  const data = (reason: string): Verdict => ({ kind: "challengeData", salt, plaintext, reason });
  if (!entries) return data("plaintext does not decode");
  if (entries.length !== header.txCount) return data(`plaintext has ${entries.length} transitions`);

  const leaves: Hex[] = [];
  const posts: Hex[] = [];
  const hashes: Hex[] = [];
  let pre = header.prevState;
  for (const [i, e] of entries.entries()) {
    const user = userTxOf(e);
    let h: Hex;
    if (e.kind === KIND_DEPOSIT || e.kind === KIND_FORCED_EXIT) h = inboxTxHash(e.inboxIndex);
    else if (user) h = userTxHash(txText(rules.rollup, user), e.signature);
    else return data(`unknown kind ${e.kind} at ${i}`);
    const post = stateDigest(e);
    leaves.push(transitionLeaf(i, h, pre, post, e.payTo, e.payAmount));
    posts.push(post);
    hashes.push(h);
    pre = post;
  }
  if (transitionsRoot(leaves) !== header.transitionsRoot) return data("plaintext does not rebuild the transitions root");

  const opening = (i: number): Opening => ({
    index: i,
    txHash: hashes[i]!,
    preState: i === 0 ? header.prevState : posts[i - 1]!,
    postState: posts[i]!,
    payTo: entries[i]!.payTo,
    payAmount: entries[i]!.payAmount,
    proof: transitionProof(leaves, i),
  });
  const last = entries.length - 1;
  if (posts[last] !== stateDigest(headerState(header))) {
    return { kind: "challengeLink", link: LINK_END, x: opening(last), y: opening(last), reason: "last transition does not end at the header's state" };
  }

  const state = args.state.clone();
  if (state.digest() !== header.prevState) throw new Error("watcher state is not at the batch's prevState");
  const nIn = Number(header.inboxEnd - header.inboxStart);
  const payouts: Opening[] = [];

  for (const [i, e] of entries.entries()) {
    const unused = state.unusedProof();
    const preOpening = state.opening();
    const fault = (reason: string, first: AccountProof, second: AccountProof, pubkey: Hex): Verdict => ({
      kind: "challengeTransition",
      opening: opening(i),
      pre: preOpening,
      post: { accountsRoot: e.accountsRoot, supply: e.supply, exited: e.exited },
      body: bodyOf(userTxOf(e) ?? inboxOf(e)),
      first,
      second,
      pubkey,
      reason: `transition ${i}: ${reason}`,
    });

    let step: Step;
    if (e.kind === KIND_DEPOSIT || e.kind === KIND_FORCED_EXIT) {
      const entry = i < nIn && e.inboxIndex === header.inboxStart + BigInt(i) ? args.inbox(e.inboxIndex) : undefined;
      if (!entry) return fault("not the inbox entry this position must hold", unused, unused, "0x");
      step = state.applyInbox(entry);
      if (!same(step.post, e) || !samePayout(step, e)) return fault("wrong state or payout", step.first, unused, "0x");
    } else {
      const tx = userTxOf(e)!;
      const key = rules.boundKey(tx.from);
      const pubkey: Hex = key ? bytesToHex(key) : "0x";
      if (i < nIn) return fault("a user transaction where an inbox entry must be", unused, unused, pubkey);
      const reason = invalidReason(tx, state.get(tx.from), rules);
      if (reason) return fault(reason, state.proof(tx.from), unused, pubkey);
      step = state.applyUser(tx, rules);
      if (!same(step.post, e) || !samePayout(step, e)) {
        return fault("wrong state or payout", step.first, step.second ?? unused, pubkey);
      }
    }
    if (step.payAmount > 0n) payouts.push(opening(i));
  }
  return { kind: "ok", next: state, payouts };
}

/** The inbox fields a plaintext entry carries, for building a fraud proof's body. */
function inboxOf(e: PlainEntry): InboxEntry {
  const deposit = e.kind === KIND_DEPOSIT;
  return {
    kind: deposit ? KIND_DEPOSIT : KIND_FORCED_EXIT,
    index: e.inboxIndex,
    account: deposit ? e.to : e.from,
    to: deposit ? e.from : e.to,
    amount: e.amount,
    nonce: e.nonce,
    time: 0n,
  };
}
