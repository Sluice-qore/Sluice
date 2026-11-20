import { concat, encodeAbiParameters, encodePacked, keccak256, stringToHex } from "viem";
import { isInbox, KIND_DEPOSIT, KIND_EXIT, KIND_TRANSFER, ZERO32, ZERO_ADDRESS } from "./types.js";
import type { Address, Hex, RollupTx, StateOpening, Step, TxBody, UserTx } from "./types.js";
import { exitText, transferText } from "./texts.js";

// Must match contracts/src/lib/Hashing.sol byte for byte.

const lower = (a: Address) => a.toLowerCase() as Address;

export function accountLeaf(account: Address, balance: bigint, nonce: bigint): Hex {
  if (balance === 0n && nonce === 0n) return ZERO32;
  return keccak256(encodePacked(["string", "address", "uint256", "uint64"], ["EG.acct.v2", lower(account), balance, nonce]));
}

export function stateDigest(s: StateOpening): Hex {
  return keccak256(
    encodePacked(["string", "bytes32", "uint256", "uint256"], ["EG.state.v2", s.accountsRoot, s.supply, s.exited]),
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

export function inboxTxHash(inboxIndex: bigint): Hex {
  return keccak256(encodePacked(["string", "uint64"], ["EG.in.v2", inboxIndex]));
}

export function userTxHash(text: string, signature: Hex): Hex {
  return keccak256(
    encodePacked(["string", "bytes32", "bytes32"], ["EG.utx.v2", keccak256(stringToHex(text)), keccak256(signature)]),
  );
}

export function txText(rollup: Address, tx: UserTx): string {
  return tx.kind === KIND_TRANSFER
    ? transferText(rollup, tx.from, tx.to, tx.amount, tx.nonce)
    : exitText(rollup, tx.from, tx.to, tx.amount, tx.nonce);
}

export function txHash(rollup: Address, tx: RollupTx): Hex {
  return isInbox(tx) ? inboxTxHash(tx.index) : userTxHash(txText(rollup, tx), tx.signature);
}

export function transitionLeaf(
  index: number,
  txHash: Hex,
  preState: Hex,
  postState: Hex,
  payTo: Address,
  payAmount: bigint,
): Hex {
  return keccak256(
    encodePacked(
      ["string", "uint32", "bytes32", "bytes32", "bytes32", "address", "uint256"],
      ["EG.tr.v2", index, txHash, preState, postState, lower(payTo), payAmount],
    ),
  );
}

export function stepLeaf(step: Step, index: number): Hex {
  return transitionLeaf(index, step.txHash, stateDigest(step.pre), stateDigest(step.post), step.payTo, step.payAmount);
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
    { name: "inboxIndex", type: "uint64" },
    { name: "signature", type: "bytes" },
    { name: "accountsRoot", type: "bytes32" },
    { name: "supply", type: "uint256" },
    { name: "exited", type: "uint256" },
    { name: "payTo", type: "address" },
    { name: "payAmount", type: "uint256" },
  ],
} as const;

export function bodyOf(tx: RollupTx): TxBody {
  if (isInbox(tx)) {
    const deposit = tx.kind === KIND_DEPOSIT;
    return {
      kind: tx.kind,
      from: deposit ? ZERO_ADDRESS : tx.account,
      to: deposit ? tx.account : tx.to,
      amount: tx.amount,
      nonce: deposit ? 0n : tx.nonce,
      inboxIndex: tx.index,
      signature: "0x",
    };
  }
  return { kind: tx.kind, from: tx.from, to: tx.to, amount: tx.amount, nonce: tx.nonce, inboxIndex: 0n, signature: tx.signature };
}

/** The transfer or exit a body carries; undefined for other kinds. */
export function userTxOf(b: TxBody): UserTx | undefined {
  if (b.kind !== KIND_TRANSFER && b.kind !== KIND_EXIT) return undefined;
  return { kind: b.kind, from: b.from, to: b.to, amount: b.amount, nonce: b.nonce, signature: b.signature };
}

export function encodePlaintext(steps: Step[]): Hex {
  return encodeAbiParameters(
    [plainTransitionAbi],
    [
      steps.map((s) => ({
        ...bodyOf(s.tx),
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
  return keccak256(encodePacked(["string", "bytes32", "bytes"], ["EG.plain.v2", salt, plaintext]));
}
