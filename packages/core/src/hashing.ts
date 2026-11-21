import { concat, encodeAbiParameters, encodePacked, keccak256, stringToHex } from "viem";
import { isInbox, isUserKind, KIND_DEPOSIT, KIND_FORCED, ZERO32, ZERO_ADDRESS } from "./types.js";
import type { Address, Hex, Policy, RollupTx, StateOpening, Step, TxBody, UserTx } from "./types.js";
import { userText } from "./texts.js";

// Must match contracts/src/lib/Hashing.sol byte for byte.

const lower = (a: Address) => a.toLowerCase() as Address;

export function isDefaultPolicy(p: Policy): boolean {
  return (
    p.cap === 0n &&
    p.allowance === 0n &&
    p.last === 0n &&
    BigInt(p.guardian) === 0n &&
    !p.frozen &&
    !p.pending &&
    p.pendingCap === 0n &&
    BigInt(p.pendingGuardian) === 0n &&
    p.pendingAt === 0n
  );
}

export function policyHash(p: Policy): Hex {
  if (isDefaultPolicy(p)) return ZERO32;
  return keccak256(
    encodePacked(
      ["string", "uint256", "uint256", "uint64", "address", "bool", "bool", "uint256", "address", "uint64"],
      ["EG.policy.v3", p.cap, p.allowance, p.last, lower(p.guardian), p.frozen, p.pending, p.pendingCap, lower(p.pendingGuardian), p.pendingAt],
    ),
  );
}

export function accountLeaf(account: Address, balance: bigint, nonce: bigint, blind: Hex, policy: Hex): Hex {
  if (balance === 0n && nonce === 0n && BigInt(policy) === 0n) return ZERO32;
  return keccak256(
    encodePacked(
      ["string", "address", "uint256", "uint64", "bytes32", "bytes32"],
      ["EG.acct.v3", lower(account), balance, nonce, blind, policy],
    ),
  );
}

export function stateDigest(s: StateOpening): Hex {
  return keccak256(
    encodePacked(["string", "bytes32", "uint256", "uint256"], ["EG.state.v3", s.accountsRoot, s.supply, s.exited]),
  );
}

export const GENESIS_OPENING: StateOpening = { accountsRoot: ZERO32, supply: 0n, exited: 0n };
export const GENESIS: Hex = stateDigest(GENESIS_OPENING);

export function pair(a: Hex, b: Hex): Hex {
  if (BigInt(a) === 0n && BigInt(b) === 0n) return ZERO32;
  return keccak256(concat([a, b]));
}

/** The accounts root reached from `leaf` at `account` through 160 siblings, leaf level first. */
export function accountsRootFrom(account: Address, leaf: Hex, siblings: Hex[]): Hex {
  if (siblings.length !== 160) throw new Error(`expected 160 siblings, got ${siblings.length}`);
  const key = BigInt(account);
  let node = leaf;
  for (let l = 0; l < 160; l++) {
    node = ((key >> BigInt(l)) & 1n) === 0n ? pair(node, siblings[l]!) : pair(siblings[l]!, node);
  }
  return node;
}

/** A deposit's commitment to its recipient (SPEC section 7). */
export function commitment(recipient: Address, salt: Hex): Hex {
  return keccak256(encodePacked(["string", "address", "bytes32"], ["EG.cm.v3", lower(recipient), salt]));
}

/** A forced transaction, or a void deposit. */
export function inboxTxHash(inboxIndex: bigint): Hex {
  return keccak256(encodePacked(["string", "uint64"], ["EG.in.v3", inboxIndex]));
}

export function depositTxHash(inboxIndex: bigint, recipient: Address, salt: Hex): Hex {
  return keccak256(encodePacked(["string", "uint64", "address", "bytes32"], ["EG.dep.v3", inboxIndex, lower(recipient), salt]));
}

export function userTxHash(text: string, signature: Hex): Hex {
  return keccak256(
    encodePacked(["string", "bytes32", "bytes32"], ["EG.utx.v3", keccak256(stringToHex(text)), keccak256(signature)]),
  );
}

/** A payment's reference: keccak256 of its text (SPEC section 18). */
export function referenceHash(reference: string): Hex {
  return reference === "" ? ZERO32 : keccak256(stringToHex(reference));
}

export function txText(rollup: Address, tx: UserTx): string {
  return userText(rollup, tx.kind, tx.from, tx.to, tx.amount, tx.nonce, tx.ref);
}

/** The hash of a user transaction, or of an inbox entry as the step applied it. */
export function txHash(rollup: Address, tx: RollupTx, body: TxBody): Hex {
  if (!isInbox(tx)) return userTxHash(txText(rollup, tx), tx.signature);
  if (tx.kind === KIND_DEPOSIT && BigInt(body.to) !== 0n) return depositTxHash(tx.index, body.to, body.salt);
  return inboxTxHash(tx.index);
}

export function transitionLeaf(
  index: number,
  txHash: Hex,
  preState: Hex,
  postState: Hex,
  payTo: Address,
  payAmount: bigint,
  blind: Hex,
): Hex {
  return keccak256(
    encodePacked(
      ["string", "uint32", "bytes32", "bytes32", "bytes32", "address", "uint256", "bytes32"],
      ["EG.tr.v3", index, txHash, preState, postState, lower(payTo), payAmount, blind],
    ),
  );
}

export function stepLeaf(step: Step, index: number): Hex {
  return transitionLeaf(index, step.txHash, stateDigest(step.pre), stateDigest(step.post), step.payTo, step.payAmount, step.blind);
}

export function treeDepth(n: number): number {
  let d = 0;
  while (1 << d < n) d++;
  return d;
}

function levels(leaves: Hex[]): Hex[][] {
  const width = 1 << treeDepth(leaves.length);
  let level: Hex[] = Array.from({ length: width }, (_, i) => leaves[i] ?? ZERO32);
  const out = [level];
  while (level.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(keccak256(concat([level[i]!, level[i + 1]!])));
    level = next;
    out.push(level);
  }
  return out;
}

export function transitionsRoot(leaves: Hex[]): Hex {
  const ls = levels(leaves);
  return ls[ls.length - 1]![0]!;
}

export function transitionProof(leaves: Hex[], index: number): Hex[] {
  const ls = levels(leaves);
  const proof: Hex[] = [];
  for (let l = 0; l < ls.length - 1; l++) proof.push(ls[l]![(index >> l) ^ 1]!);
  return proof;
}

export function transitionsRootFrom(leaf: Hex, index: number, proof: Hex[]): Hex {
  let node = leaf;
  proof.forEach((s, l) => {
    node = ((index >> l) & 1) === 0 ? keccak256(concat([node, s])) : keccak256(concat([s, node]));
  });
  return node;
}

export const plainTransitionAbi = {
  type: "tuple[]",
  components: [
    { name: "kind", type: "uint8" },
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint64" },
    { name: "ref", type: "bytes32" },
    { name: "inboxIndex", type: "uint64" },
    { name: "signature", type: "bytes" },
    { name: "salt", type: "bytes32" },
    { name: "blind", type: "bytes32" },
    { name: "accountsRoot", type: "bytes32" },
    { name: "supply", type: "uint256" },
    { name: "exited", type: "uint256" },
    { name: "payTo", type: "address" },
    { name: "payAmount", type: "uint256" },
  ],
} as const;

/** A user transaction's body. Inbox bodies come from the step that applied them. */
export function userBody(tx: UserTx): TxBody {
  return { kind: tx.kind, from: tx.from, to: tx.to, amount: tx.amount, nonce: tx.nonce, ref: tx.ref, inboxIndex: 0n, signature: tx.signature, salt: ZERO32 };
}

/** An inbox transition's body: the index, and for a credited deposit the recipient and salt. */
export function inboxBody(kind: typeof KIND_DEPOSIT | typeof KIND_FORCED, index: bigint, recipient: Address = ZERO_ADDRESS, salt: Hex = ZERO32): TxBody {
  return { kind, from: ZERO_ADDRESS, to: recipient, amount: 0n, nonce: 0n, ref: ZERO32, inboxIndex: index, signature: "0x", salt };
}

/** The user transaction a body carries; undefined for inbox kinds. */
export function userTxOf(b: TxBody): UserTx | undefined {
  if (!isUserKind(b.kind)) return undefined;
  return { kind: b.kind, from: b.from, to: b.to, amount: b.amount, nonce: b.nonce, ref: b.ref, signature: b.signature };
}

export function encodePlaintext(steps: Step[]): Hex {
  return encodeAbiParameters(
    [plainTransitionAbi],
    [
      steps.map((s) => ({
        ...s.body,
        blind: s.blind,
        accountsRoot: s.post.accountsRoot,
        supply: s.post.supply,
        exited: s.post.exited,
        payTo: s.payTo,
        payAmount: s.payAmount,
      })),
    ],
  );
}

export function plaintextHash(salt: Hex, plaintext: Hex): Hex {
  return keccak256(encodePacked(["string", "bytes32", "bytes"], ["EG.plain.v3", salt, plaintext]));
}
