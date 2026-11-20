// Writes vectors/core-v1.json. contracts/test/Vectors.t.sol rebuilds every value with the
// Solidity libraries, so the contract and this library cannot drift apart.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, stringToHex } from "viem";
import {
  accountLeaf,
  alarmText,
  batchText,
  depositTxHash,
  encodePlaintext,
  exitText,
  plaintextHash,
  resumeText,
  SparseMerkleTree,
  transferText,
  transitionLeaf,
  transitionProof,
  transitionsRoot,
  userTxHash,
  vetoText,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_TRANSFER,
} from "../src/index.js";
import type { Address, BatchHeader, Hex } from "../src/index.js";

const rollup: Address = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const alice: Address = "0x00000000000000000000000000000000000A11cE";
const bob: Address = "0x0000000000000000000000000000000000000B0b";
const carol: Address = "0xCa11000000000000000000000000000000000000";
const sig: Hex = `0x${"ab".repeat(4627)}`;

const transfer = transferText(rollup, alice, bob, 1_500_000_000_000_000_000n, 7n);
const exit = exitText(rollup, alice, 2n * 10n ** 18n, 8n);
const header: BatchHeader = {
  index: 12n,
  prevRoot: keccak256(stringToHex("prev")),
  postRoot: keccak256(stringToHex("post")),
  transitionsRoot: keccak256(stringToHex("transitions")),
  txCount: 3,
  depositsStart: 4n,
  depositsEnd: 6n,
  dataHash: keccak256(stringToHex("data")),
  plaintextHash: keccak256(stringToHex("plain")),
};

const accounts: [Address, bigint, bigint, bigint][] = [
  [alice, 10n ** 18n, 3n, 0n],
  [bob, 0n, 1n, 5n * 10n ** 17n],
  [carol, 42n * 10n ** 12n, 0n, 0n],
];
const tree = new SparseMerkleTree();
for (const [a, b, n, e] of accounts) tree.set(a, accountLeaf(a, b, n, e));

const leaves = [0, 1, 2, 3, 4].map((i) =>
  transitionLeaf(i, keccak256(stringToHex(`tx${i}`)), keccak256(stringToHex(`pre${i}`)), keccak256(stringToHex(`post${i}`))),
);

const salt = keccak256(stringToHex("salt"));
const plaintext = encodePlaintext([
  { tx: { kind: KIND_DEPOSIT, depositIndex: 4n, to: alice, amount: 10n ** 18n }, pre: leaves[0]!, post: leaves[1]! },
  { tx: { kind: KIND_TRANSFER, from: alice, to: bob, amount: 10n ** 12n, nonce: 0n, signature: sig }, pre: leaves[1]!, post: leaves[2]! },
  { tx: { kind: KIND_EXIT, from: bob, to: "0x0000000000000000000000000000000000000000", amount: 10n ** 12n, nonce: 0n, signature: "0x" }, pre: leaves[2]!, post: leaves[3]! },
]);

const vectors = {
  rollup,
  alice,
  bob,
  carol,
  signature: sig,
  texts: {
    transfer,
    exit,
    batch: batchText(rollup, header),
    alarm: alarmText(rollup, alice, 12n, 2, 9n),
    resume: resumeText(rollup, bob, 3n),
    veto: vetoText(rollup, carol, 17n),
  },
  header: { ...header, index: header.index.toString(), depositsStart: "4", depositsEnd: "6" },
  hashes: {
    depositTx: depositTxHash(4n, alice, 10n ** 18n),
    userTx: userTxHash(transfer, sig),
    accountLeafAlice: accountLeaf(alice, 10n ** 18n, 3n, 0n),
    emptyLeaf: accountLeaf(bob, 0n, 0n, 0n),
  },
  smt: {
    root: tree.root(),
    bobSiblings: tree.siblings(bob),
    bob: { balance: "0", nonce: "1", exitTotal: (5n * 10n ** 17n).toString() },
  },
  transitions: {
    leaves,
    root: transitionsRoot(leaves),
    index: 3,
    proof: transitionProof(leaves, 3),
  },
  plaintext: { salt, data: plaintext, hash: plaintextHash(salt, plaintext) },
};

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../../../vectors/core-v1.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(vectors, null, 2) + "\n");
console.log(`wrote ${out}`);
