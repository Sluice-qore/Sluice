import { concat, encodeAbiParameters, encodePacked, keccak256, stringToHex } from "viem";
import { KIND_DEPOSIT, KIND_EXIT, KIND_TRANSFER, ZERO32, ZERO_ADDRESS } from "./types.js";
import type { Address, Hex, RollupTx, Step } from "./types.js";
import { exitText, transferText } from "./texts.js";

// Must match contracts/src/lib/Hashing.sol byte for byte.

const lower = (a: Address) => a.toLowerCase() as Address;

export function accountLeaf(account: Address, balance: bigint, nonce: bigint, exitTotal: bigint): Hex {
  if (balance === 0n && nonce === 0n && exitTotal === 0n) return ZERO32;
  return keccak256(
    encodePacked(["string", "address", "uint256", "uint64", "uint256"], ["EG.acct.v1", lower(account), balance, nonce, exitTotal]),
  );
}

export function pair(a: Hex, b: Hex): Hex {
  if (BigInt(a) === 0n && BigInt(b) === 0n) return ZERO32;
  return keccak256(concat([a, b]));
}

/** The root reached from `leaf` at `account` through 160 siblings, leaf level first. */
export function stateRootFrom(account: Address, leaf: Hex, siblings: Hex[]): Hex {
  if (siblings.length !== 160) throw new Error(`expected 160 siblings, got ${siblings.length}`);
  const key = BigInt(account);
  let node = leaf;
  for (let l = 0; l < 160; l++) {
    node = ((key >> BigInt(l)) & 1n) === 0n ? pair(node, siblings[l]!) : pair(siblings[l]!, node);
  }
  return node;
}

export function depositTxHash(depositIndex: bigint, to: Address, amount: bigint): Hex {
  return keccak256(encodePacked(["string", "uint64", "address", "uint256"], ["EG.dep.v1", depositIndex, lower(to), amount]));
}

export function userTxHash(text: string, signature: Hex): Hex {
  return keccak256(
    encodePacked(["string", "bytes32", "bytes32"], ["EG.utx.v1", keccak256(stringToHex(text)), keccak256(signature)]),
  );
}

export function txText(rollup: Address, tx: RollupTx): string {
  if (tx.kind === KIND_TRANSFER) return transferText(rollup, tx.from, tx.to, tx.amount, tx.nonce);
  if (tx.kind === KIND_EXIT) return exitText(rollup, tx.from, tx.amount, tx.nonce);
  throw new Error("deposits have no text");
}

export function txHash(rollup: Address, tx: RollupTx): Hex {
  return tx.kind === KIND_DEPOSIT
    ? depositTxHash(tx.depositIndex, tx.to, tx.amount)
    : userTxHash(txText(rollup, tx), tx.signature);
}

export function transitionLeaf(index: number, txHash: Hex, preRoot: Hex, postRoot: Hex): Hex {
  return keccak256(
    encodePacked(["string", "uint32", "bytes32", "bytes32", "bytes32"], ["EG.tr.v1", index, txHash, preRoot, postRoot]),
  );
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

const plainTransition = {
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
} as const;

export function encodePlaintext(steps: Pick<Step, "tx" | "pre" | "post">[]): Hex {
  return encodeAbiParameters(
    [plainTransition],
    [
      steps.map(({ tx, pre, post }) =>
        tx.kind === KIND_DEPOSIT
          ? {
              kind: tx.kind,
              from: ZERO_ADDRESS,
              to: tx.to,
              amount: tx.amount,
              nonce: 0n,
              depositIndex: tx.depositIndex,
              signature: "0x" as Hex,
              preRoot: pre,
              postRoot: post,
            }
          : {
              kind: tx.kind,
              from: tx.from,
              to: tx.to,
              amount: tx.amount,
              nonce: tx.nonce,
              depositIndex: 0n,
              signature: tx.signature,
              preRoot: pre,
              postRoot: post,
            },
      ),
    ],
  );
}

export function plaintextHash(salt: Hex, plaintext: Hex): Hex {
  return keccak256(encodePacked(["string", "bytes32", "bytes"], ["EG.plain.v1", salt, plaintext]));
}
