// Writes vectors/core-v2.json. contracts/test/Vectors.t.sol rebuilds every value with the
// Solidity libraries, runs the Adjudicator on a whole batch this library built, and checks that
// a fraud proof this library built convinces it. So the contracts and this library cannot drift.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, stringToHex } from "viem";
import {
  accountLeaf,
  alarmText,
  attestText,
  batchText,
  checkBatch,
  draftBatch,
  encodePlaintext,
  exitText,
  finishHeader,
  GENESIS,
  inboxTxHash,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_FORCED_EXIT,
  KIND_TRANSFER,
  plaintextHash,
  pqKeyFromSeed,
  resumeText,
  RollupState,
  signinText,
  signText,
  SparseMerkleTree,
  stateDigest,
  stepLeaf,
  transferText,
  transitionProof,
  transitionsRoot,
  userTxHash,
  vetoText,
} from "../src/index.js";
import { ZERO_ADDRESS } from "../src/index.js";
import type { Address, Hex, InboxEntry, Rules, Step, UserTx } from "../src/index.js";

const chainId = "qorechain-diana";
const rollup: Address = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const alice: Address = "0x00000000000000000000000000000000000a11ce";
const bob: Address = "0x0000000000000000000000000000000000000b0b";
const carol: Address = "0xca11000000000000000000000000000000000000";
const dave: Address = "0x00000000000000000000000000000000000da7e0";
const sig: Hex = `0x${"ab".repeat(4627)}`;
const QOR = 10n ** 18n;

const key = (name: string) => pqKeyFromSeed(new TextEncoder().encode(name.padEnd(32, ".")));
const keys = { [alice]: key("alice"), [bob]: key("bob") } as Record<Address, ReturnType<typeof key>>;
const rules: Rules = { rollup, chainId, minExit: QOR / 10n, boundKey: (a) => keys[a.toLowerCase() as Address]?.publicKey };

const sign = (from: Address, text: string) => signText(keys[from]!, chainId, text);

// Texts and single hashes.
const transfer = transferText(rollup, alice, bob, 1_500_000_000_000_000_000n, 7n);
const exit = exitText(rollup, alice, dave, 2n * QOR, 8n);
const opening = { accountsRoot: keccak256(stringToHex("accounts")), supply: 5n * QOR, exited: QOR };

const tree = new SparseMerkleTree();
tree.set(alice, accountLeaf(alice, QOR, 3n));
tree.set(bob, accountLeaf(bob, 0n, 1n));
tree.set(carol, accountLeaf(carol, 42n * 10n ** 12n, 0n));

// A real batch: a deposit and a forced exit from the inbox, then a transfer and an exit to dave.
const inbox: InboxEntry[] = [
  { kind: KIND_DEPOSIT, index: 4n, account: alice, to: "0x0000000000000000000000000000000000000000", amount: 3n * QOR, nonce: 0n, time: 0n },
  { kind: KIND_FORCED_EXIT, index: 5n, account: alice, to: dave, amount: QOR, nonce: 0n, time: 0n },
];
const userTx = (kind: typeof KIND_TRANSFER | typeof KIND_EXIT, from: Address, to: Address, amount: bigint, nonce: bigint): UserTx => {
  const text = kind === KIND_TRANSFER ? transferText(rollup, from, to, amount, nonce) : exitText(rollup, from, to, amount, nonce);
  return { kind, from, to, amount, nonce, signature: sign(from, text) };
};
const txs = [userTx(KIND_TRANSFER, alice, bob, QOR, 1n), userTx(KIND_EXIT, bob, dave, QOR / 2n, 0n)];
const start = new RollupState(rollup);
const salt = keccak256(stringToHex("salt"));
const draft = draftBatch(start.clone(), rules, { index: 0n, inboxStart: 4n, inbox, txs, salt, maxTxs: 16 });
const header = finishHeader(draft, keccak256(stringToHex("sealed")));

// A sequencer that ignores the forced exit: it credits the deposit, then treats the forced exit
// as a no-op. The watcher's fraud proof for it must convince the Adjudicator.
const lieState = new RollupState(rollup);
const deposited = lieState.applyInbox(inbox[0]!);
const noop: Step = {
  tx: inbox[1]!,
  txHash: inboxTxHash(5n),
  pre: lieState.opening(),
  post: lieState.opening(),
  payTo: ZERO_ADDRESS,
  payAmount: 0n,
  first: lieState.proof(alice),
};
const lie = [deposited, noop];
const lieLeaves = lie.map((s, i) => stepLeaf(s, i));
const liePlain = encodePlaintext(lie);
const lieHeader = {
  ...header,
  ...noop.post,
  transitionsRoot: transitionsRoot(lieLeaves),
  txCount: 2,
  inboxEnd: 6n,
  plaintextHash: plaintextHash(salt, liePlain),
};
const verdict = checkBatch({ state: start, rules, header: lieHeader, salt, plaintext: liePlain, inbox: (i) => inbox.find((e) => e.index === i) });

const vectors = {
  chainId,
  rollup,
  alice,
  bob,
  carol,
  dave,
  signature: sig,
  texts: {
    transfer,
    exit,
    batch: batchText(rollup, header),
    attest: attestText(rollup, bob, 12n, stateDigest(opening), keccak256(stringToHex("data"))),
    alarm: alarmText(rollup, alice, 12n, 2, 9n),
    resume: resumeText(rollup, bob, 3n),
    veto: vetoText(rollup, carol, 17n),
    signin: signinText(rollup, alice, 1_795_200_000n),
  },
  hashes: {
    inboxTx: inboxTxHash(4n),
    userTx: userTxHash(transfer, sig),
    accountLeafAlice: accountLeaf(alice, QOR, 3n),
    emptyLeaf: accountLeaf(bob, 0n, 0n),
    genesis: GENESIS,
    state: stateDigest(opening),
    stateOpening: { ...opening, supply: opening.supply.toString(), exited: opening.exited.toString() },
  },
  smt: { root: tree.root(), bobSiblings: tree.siblings(bob), bob: { balance: "0", nonce: "1" } },
  batch: {
    header: Object.fromEntries(Object.entries(header).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    leaves: draft.leaves,
    proof3: transitionProof(draft.leaves, 3),
    salt,
    plaintext: draft.plaintext,
    payout3: { to: draft.steps[3]!.payTo, amount: draft.steps[3]!.payAmount.toString() },
    forcedExit: { account: alice, to: dave, amount: QOR.toString(), nonce: "0" },
  },
  fraud:
    verdict.kind === "challengeTransition"
      ? {
          transitionsRoot: lieHeader.transitionsRoot,
          postState: stateDigest(noop.post),
          opening: { ...verdict.opening, payAmount: verdict.opening.payAmount.toString() },
          pre: { ...verdict.pre, supply: verdict.pre.supply.toString(), exited: verdict.pre.exited.toString() },
          post: { ...verdict.post, supply: verdict.post.supply.toString(), exited: verdict.post.exited.toString() },
          inboxIndex: verdict.body.inboxIndex.toString(),
          first: { ...verdict.first, balance: verdict.first.balance.toString(), nonce: verdict.first.nonce.toString() },
          reason: verdict.reason,
        }
      : (() => {
          throw new Error(`expected a transition challenge, got ${verdict.kind}`);
        })(),
};

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../../../vectors/core-v2.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(vectors, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(`wrote ${out}: ${draft.steps.length} transitions, fraud verdict "${vectors.fraud.reason}"`);
