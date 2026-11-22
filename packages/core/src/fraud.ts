import { bytesToHex, decodeAbiParameters } from "viem";
import {
  commitment,
  depositTxHash,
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
import { RollupState } from "./state.js";
import type { Rules } from "./state.js";
import { isInbox, KIND_DEPOSIT, KIND_FORCED } from "./types.js";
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
  blind: Hex;
  proof: Hex[];
}

export interface PlainEntry extends TxBody {
  blind: Hex;
  accountsRoot: Hex;
  supply: bigint;
  exited: bigint;
  payTo: Address;
  payAmount: bigint;
}

/** A payout a final batch records, and the account it came from. */
export interface Payout {
  opening: Opening;
  /** The exit's sender, the forced transaction's signer, or a void deposit's depositor. */
  from: Address;
}

/** What the watcher should do about a batch. Each challenge maps to one contract call. */
export type Verdict =
  | { kind: "ok"; next: RollupState; payouts: Payout[] }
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
      /** Only the payout is wrong: the state is honest, so a late proof repairs it and the batch stays. */
      payoutOnly?: boolean;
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

const credited = (e: PlainEntry) => BigInt(e.to) !== 0n;

/** The transaction hash a plaintext entry claims; undefined for an unknown kind. */
function plainTxHash(rollup: Address, e: PlainEntry): Hex | undefined {
  if (e.kind === KIND_DEPOSIT) return credited(e) ? depositTxHash(e.inboxIndex, e.to, e.salt) : inboxTxHash(e.inboxIndex);
  if (e.kind === KIND_FORCED) return inboxTxHash(e.inboxIndex);
  const user = userTxOf(e);
  return user && userTxHash(txText(rollup, user), e.signature);
}

/** Every transition's opening, rebuilt from a batch's plaintext; null if the plaintext does not decode. */
export function openingsOf(rollup: Address, header: BatchHeader, plaintext: Hex): Opening[] | null {
  const entries = decodePlaintext(plaintext);
  if (!entries) return null;
  const hashes: Hex[] = [];
  const posts: Hex[] = [];
  const leaves: Hex[] = [];
  let pre = header.prevState;
  for (const [i, e] of entries.entries()) {
    const h = plainTxHash(rollup, e);
    if (!h) return null;
    const post = stateDigest(e);
    hashes.push(h);
    posts.push(post);
    leaves.push(transitionLeaf(i, h, pre, post, e.payTo, e.payAmount, e.blind));
    pre = post;
  }
  return entries.map((e, i) => ({
    index: i,
    txHash: hashes[i]!,
    preState: i === 0 ? header.prevState : posts[i - 1]!,
    postState: posts[i]!,
    payTo: e.payTo,
    payAmount: e.payAmount,
    blind: e.blind,
    proof: transitionProof(leaves, i),
  }));
}

const sameState = (s: StateOpening, e: PlainEntry) =>
  s.accountsRoot === e.accountsRoot && s.supply === e.supply && s.exited === e.exited;
const samePayout = (step: Step, e: PlainEntry) => step.payTo.toLowerCase() === e.payTo.toLowerCase() && step.payAmount === e.payAmount;
// A created leaf has a nonzero blind; a transition that creates none records 0.
const sameBlind = (step: Step, e: PlainEntry) => (step.created ? BigInt(e.blind) !== 0n : BigInt(e.blind) === 0n);

/**
 * Re-checks a batch against the trusted state at its prevState and returns the cheapest
 * provable fault, or the state after the batch with the payouts it records.
 *
 * `convicted(i)`: transition i's payout was proven a lie after the batch was final (SPEC section
 * 11). Its state is honest, so the batch stays and is followed; the contract voided the lie and
 * queued the right payout, so the lie is left out of the payouts here. A payout lie not yet
 * convicted is returned as a fault with `payoutOnly` set, so each one can be convicted in turn.
 */
export function checkBatch(args: {
  state: RollupState;
  rules: Rules;
  header: BatchHeader;
  salt: Hex;
  plaintext: Hex;
  inbox(index: bigint): InboxEntry | undefined;
  convicted?: (i: number) => boolean;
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
    const h = plainTxHash(rules.rollup, e);
    if (!h) return data(`unknown kind ${e.kind} at ${i}`);
    const post = stateDigest(e);
    leaves.push(transitionLeaf(i, h, pre, post, e.payTo, e.payAmount, e.blind));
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
    blind: entries[i]!.blind,
    proof: transitionProof(leaves, i),
  });
  const last = entries.length - 1;
  if (posts[last] !== stateDigest(headerState(header))) {
    return { kind: "challengeLink", link: LINK_END, x: opening(last), y: opening(last), reason: "last transition does not end at the header's state" };
  }

  const state = args.state.clone();
  if (state.digest() !== header.prevState) throw new Error("watcher state is not at the batch's prevState");
  const nIn = Number(header.inboxEnd - header.inboxStart);
  const payouts: Payout[] = [];

  for (const [i, e] of entries.entries()) {
    const unused = state.unusedProof();
    const preOpening = state.opening();
    const fault = (reason: string, first: AccountProof, second: AccountProof, pubkey: Hex): Verdict => ({
      kind: "challengeTransition",
      opening: opening(i),
      pre: preOpening,
      post: { accountsRoot: e.accountsRoot, supply: e.supply, exited: e.exited },
      body: { kind: e.kind, from: e.from, to: e.to, amount: e.amount, nonce: e.nonce, ref: e.ref, inboxIndex: e.inboxIndex, signature: e.signature, salt: e.salt },
      first,
      second,
      pubkey,
      reason: `transition ${i}: ${reason}`,
    });

    let step: Step;
    let pubkey: Hex = "0x";
    if (e.kind === KIND_DEPOSIT || e.kind === KIND_FORCED) {
      const entry = i < nIn && e.inboxIndex === header.inboxStart + BigInt(i) ? args.inbox(e.inboxIndex) : undefined;
      if (!entry) return fault("not the inbox entry this position must hold", unused, unused, pubkey);
      if (credited(e)) {
        if (entry.kind !== KIND_DEPOSIT || commitment(e.to, e.salt) !== entry.data) {
          return fault("a deposit credited without an opening of its commitment", unused, unused, pubkey);
        }
        step = state.applyInbox({ ...entry, opening: { recipient: e.to, salt: e.salt } }, header.time, e.blind, rules);
      } else {
        step = state.applyInbox({ ...entry, opening: undefined }, header.time, e.blind, rules);
      }
    } else {
      const tx = userTxOf(e)!;
      const key = rules.boundKey(tx.from);
      pubkey = key ? bytesToHex(key) : "0x";
      if (i < nIn) return fault("a user transaction where an inbox entry must be", unused, unused, pubkey);
      const why = state.reason(tx, header.time, rules, true);
      if (why) {
        const p = state.challengeProofs(tx, header.time);
        return fault(why, p.first, p.second, pubkey);
      }
      step = state.applyUser(tx, header.time, e.blind, rules);
    }
    if (!sameState(step.post, e) || !sameBlind(step, e)) {
      return fault("wrong state or blind", step.first, step.second ?? unused, pubkey);
    }
    const paysRight = samePayout(step, e);
    if (!paysRight && !args.convicted?.(i)) {
      return { ...(fault("wrong payout", step.first, step.second ?? unused, pubkey) as Extract<Verdict, { kind: "challengeTransition" }>), payoutOnly: true };
    }
    if (step.payAmount > 0n && paysRight) payouts.push({ opening: opening(i), from: payerOf(step) });
  }
  return { kind: "ok", next: state, payouts };
}

function payerOf(step: Step): Address {
  return (isInbox(step.tx) ? step.tx.account : step.tx.from).toLowerCase() as Address;
}
