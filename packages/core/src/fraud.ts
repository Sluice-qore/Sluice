import { bytesToHex, decodeAbiParameters } from "viem";
import {
  depositTxHash,
  plaintextHash,
  transitionLeaf,
  transitionProof,
  transitionsRoot,
  txText,
  userTxHash,
} from "./hashing.js";
import { invalidReason, RollupState } from "./state.js";
import type { Rules } from "./state.js";
import { KIND_DEPOSIT, KIND_EXIT, KIND_TRANSFER } from "./types.js";
import type { AccountProof, Address, BatchHeader, Hex, UserTx } from "./types.js";

export const LINK_START = 1;
export const LINK_END = 2;
export const LINK_GAP = 3;

export interface Opening {
  index: number;
  txHash: Hex;
  preRoot: Hex;
  postRoot: Hex;
  proof: Hex[];
}

export interface TxBody {
  kind: number;
  from: Address;
  to: Address;
  amount: bigint;
  nonce: bigint;
  depositIndex: bigint;
  signature: Hex;
}

export interface PlainEntry extends TxBody {
  preRoot: Hex;
  postRoot: Hex;
}

/** What the watcher should do about a batch. Each challenge maps to one contract call. */
export type Verdict =
  | { kind: "ok"; next: RollupState }
  | { kind: "unavailable"; reason: string }
  | { kind: "challengeData"; salt: Hex; plaintext: Hex; reason: string }
  | { kind: "challengeLink"; link: number; x: Opening; y: Opening; reason: string }
  | {
      kind: "challengeTransition";
      opening: Opening;
      body: TxBody;
      first: AccountProof;
      second: AccountProof;
      pubkey: Hex;
      reason: string;
    };

const plainAbi = [
  {
    type: "tuple[]",
    components: [
      { name: "kind", type: "uint8" },
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "nonce", type: "uint64" },
      { name: "depositIndex", type: "uint64" },
      { name: "signature", type: "bytes" },
      { name: "preRoot", type: "bytes32" },
      { name: "postRoot", type: "bytes32" },
    ],
  },
] as const;

export function decodePlaintext(plaintext: Hex): PlainEntry[] | null {
  try {
    return [...decodeAbiParameters(plainAbi, plaintext)[0]];
  } catch {
    return null;
  }
}

/**
 * Re-checks a batch against the trusted state at its prevRoot and returns the cheapest
 * provable fault, or the state after the batch.
 */
export function checkBatch(args: {
  state: RollupState;
  rules: Rules;
  header: BatchHeader;
  salt: Hex;
  plaintext: Hex;
  deposit(index: bigint): { to: Address; amount: bigint } | undefined;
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
  for (const [i, e] of entries.entries()) {
    let h: Hex;
    if (e.kind === KIND_DEPOSIT) h = depositTxHash(e.depositIndex, e.to, e.amount);
    else if (e.kind === KIND_TRANSFER || e.kind === KIND_EXIT) h = userTxHash(txText(rules.rollup, e as UserTx), e.signature);
    else return data(`unknown kind ${e.kind} at ${i}`);
    leaves.push(transitionLeaf(i, h, e.preRoot, e.postRoot));
  }
  if (transitionsRoot(leaves) !== header.transitionsRoot) return data("plaintext does not rebuild the transitions root");

  const opening = (i: number): Opening => ({
    index: i,
    txHash: txHashOf(rules.rollup, entries[i]!),
    preRoot: entries[i]!.preRoot,
    postRoot: entries[i]!.postRoot,
    proof: transitionProof(leaves, i),
  });
  const last = entries.length - 1;
  if (entries[0]!.preRoot !== header.prevRoot) {
    return { kind: "challengeLink", link: LINK_START, x: opening(0), y: opening(0), reason: "first transition does not start at prevRoot" };
  }
  for (let i = 1; i <= last; i++) {
    if (entries[i]!.preRoot !== entries[i - 1]!.postRoot) {
      return { kind: "challengeLink", link: LINK_GAP, x: opening(i - 1), y: opening(i), reason: `gap before transition ${i}` };
    }
  }
  if (entries[last]!.postRoot !== header.postRoot) {
    return { kind: "challengeLink", link: LINK_END, x: opening(last), y: opening(last), reason: "last transition does not end at postRoot" };
  }

  const state = args.state.clone();
  if (state.root() !== header.prevRoot) throw new Error("watcher state is not at the batch's prevRoot");
  const nDep = Number(header.depositsEnd - header.depositsStart);

  for (const [i, e] of entries.entries()) {
    const unused = state.unusedProof();
    const fault = (reason: string, first: AccountProof, second: AccountProof, pubkey: Hex): Verdict => ({
      kind: "challengeTransition",
      opening: opening(i),
      body: bodyOf(e),
      first,
      second,
      pubkey,
      reason: `transition ${i}: ${reason}`,
    });

    if (e.kind === KIND_DEPOSIT) {
      const q = args.deposit(e.depositIndex);
      if (i >= nDep || e.depositIndex !== header.depositsStart + BigInt(i) || !q || q.amount !== e.amount || q.to.toLowerCase() !== e.to.toLowerCase()) {
        return fault("deposit does not match the queue", unused, unused, "0x");
      }
      const step = state.applyDeposit({ kind: KIND_DEPOSIT, depositIndex: e.depositIndex, to: e.to, amount: e.amount });
      if (step.post !== e.postRoot) return fault("wrong post root", step.first, unused, "0x");
      continue;
    }

    const tx = e as UserTx;
    const key = rules.boundKey(tx.from);
    const pubkey: Hex = key ? bytesToHex(key) : "0x";
    if (i < nDep) return fault("user transaction inside the deposit range", unused, unused, pubkey);
    const reason = invalidReason(tx, state.get(tx.from), rules);
    if (reason) return fault(reason, state.proof(tx.from), unused, pubkey);
    const step = state.applyUser(tx, rules);
    if (step.post !== e.postRoot) return fault("wrong post root", step.first, step.second ?? unused, pubkey);
  }
  return { kind: "ok", next: state };
}

function bodyOf(e: PlainEntry): TxBody {
  return { kind: e.kind, from: e.from, to: e.to, amount: e.amount, nonce: e.nonce, depositIndex: e.depositIndex, signature: e.signature };
}

function txHashOf(rollup: Address, e: PlainEntry): Hex {
  return e.kind === KIND_DEPOSIT ? depositTxHash(e.depositIndex, e.to, e.amount) : userTxHash(txText(rollup, e as UserTx), e.signature);
}
