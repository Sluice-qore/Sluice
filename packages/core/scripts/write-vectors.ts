// Writes vectors/core-v5.json. contracts/test/Vectors.t.sol rebuilds every value with the
// Solidity libraries, replays the same policy arithmetic, runs the Adjudicator on a whole batch
// this library built, and checks that two fraud proofs this library built convince it. So the
// contracts and this library cannot drift.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, stringToHex } from "viem";
import {
  accountLeaf,
  alarmText,
  attestText,
  batchText,
  change,
  checkBatch,
  commitment,
  DEFAULT_POLICY,
  depositTxHash,
  draftBatch,
  encodePlaintext,
  exitText,
  finishHeader,
  GENESIS,
  guardText,
  inboxBody,
  inboxTxHash,
  KIND_CANCEL,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_FORCED,
  KIND_FREEZE,
  KIND_POLICY,
  KIND_TRANSFER,
  KIND_UNFREEZE,
  plaintextHash,
  policyHash,
  policyText,
  pqKeyFromSeed,
  promiseText,
  takeoverText,
  demandText,
  referenceHash,
  resumeText,
  RollupState,
  setCap,
  settle,
  signinText,
  signText,
  SparseMerkleTree,
  spend,
  stateDigest,
  stepLeaf,
  transferText,
  transitionProof,
  transitionsRoot,
  userTxHash,
  vetoText,
  ZERO32,
  ZERO_ADDRESS,
} from "../src/index.js";
import type { Address, Hex, InboxEntry, Policy, Rules, Step, UserTx } from "../src/index.js";

const chainId = "qorechain-diana";
const rollup: Address = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const alice: Address = "0x00000000000000000000000000000000000a11ce";
const bob: Address = "0x0000000000000000000000000000000000000b0b";
const carol: Address = "0xca11000000000000000000000000000000000000";
const dave: Address = "0x00000000000000000000000000000000000da7e0";
const sig: Hex = `0x${"ab".repeat(4627)}`;
const QOR = 10n ** 18n;
const DELAY = 86_400n;
const TIME = 1_795_000_000n;

const key = (name: string) => pqKeyFromSeed(new TextEncoder().encode(name.padEnd(32, ".")));
const keys = { [alice]: key("alice"), [bob]: key("bob"), [carol]: key("carol") } as Record<Address, ReturnType<typeof key>>;
const rules: Rules = {
  rollup,
  chainId,
  minExit: QOR / 10n,
  policyDelay: DELAY,
  boundKey: (a) => keys[a.toLowerCase() as Address]?.publicKey,
};
const sign = (from: Address, text: string) => signText(keys[from]!, chainId, text);
let blinds = 0;
const nextBlind = () => keccak256(stringToHex(`blind ${blinds++}`));

// Texts and single hashes.
const ref = referenceHash("invoice 7");
const transfer = transferText(rollup, alice, bob, 1_500_000_000_000_000_000n, 7n, ref);
const exit = exitText(rollup, alice, dave, 2n * QOR, 8n);
const opening = { accountsRoot: keccak256(stringToHex("accounts")), supply: 5n * QOR, exited: QOR };
const saltA = keccak256(stringToHex("deposit salt"));

// The policy arithmetic, step by step; Vectors.t.sol replays the same sequence.
const policySteps: { hash: Hex; ok: boolean }[] = [];
let p: Policy = { ...DEFAULT_POLICY };
const record = (q: Policy | null) => {
  policySteps.push({ hash: policyHash(q ?? p), ok: q !== null });
  if (q) p = q;
};
record(setCap(p, 1_500_000_000_000_000_000n, 1000n));
record(spend(p, QOR / 2n, 1000n));
record(spend(p, 1_300_000_000_000_000_000n, 1600n));
record(spend(p, 1_200_000_000_000_000_000n, 1600n));
record(change(p, 3n * QOR, carol, 2000n, DELAY));
record(change(p, 4n * QOR, carol, 3000n, DELAY));
record(settle(p, 3000n + DELAY));
record({ ...settle(p, 3000n + DELAY), frozen: true });
record(spend(p, 1n, 3000n + DELAY + 10n));
record(change(p, 0n, ZERO_ADDRESS, 3000n + DELAY + 20n, DELAY));
record(settle(p, 3000n + 2n * DELAY + 20n));

const tree = new SparseMerkleTree();
const policed: Policy = { ...DEFAULT_POLICY, cap: QOR, allowance: QOR / 4n, last: 900n, guardian: carol };
tree.set(alice, accountLeaf(alice, QOR, 3n, nextBlind(), policyHash(policed)));
tree.set(bob, accountLeaf(bob, 0n, 1n, keccak256(stringToHex("bob's blind")), ZERO32));
tree.set(carol, accountLeaf(carol, 42n * 10n ** 12n, 0n, nextBlind(), ZERO32));

// A real batch at TIME: alice's deposit, bob's deposit the sequencer cannot open (void), alice's
// forced exit; then alice sets a cap and a guardian, pays bob with a reference, carol freezes
// alice (creating carol's leaf), and bob exits to dave.
const deposit = (index: bigint, account: Address, amount: bigint, recipient?: Address): InboxEntry => ({
  kind: KIND_DEPOSIT,
  index,
  account,
  inner: 0,
  to: ZERO_ADDRESS,
  amount,
  nonce: 0n,
  data: commitment(recipient ?? account, saltA),
  time: 0n,
  opening: recipient ? { recipient, salt: saltA } : undefined,
});
const inbox: InboxEntry[] = [
  deposit(4n, alice, 3n * QOR, alice),
  deposit(5n, bob, QOR),
  { kind: KIND_FORCED, index: 6n, account: alice, inner: KIND_EXIT, to: dave, amount: QOR, nonce: 0n, data: ZERO32, time: 0n },
];
const user = (kind: UserTx["kind"], from: Address, to: Address, amount: bigint, nonce: bigint, r: Hex = ZERO32): UserTx => {
  const text =
    kind === KIND_TRANSFER
      ? transferText(rollup, from, to, amount, nonce, r)
      : kind === KIND_EXIT
        ? exitText(rollup, from, to, amount, nonce)
        : kind === KIND_POLICY
          ? policyText(rollup, from, amount, to, nonce)
          : guardText(rollup, kind, from, to, nonce);
  return { kind, from, to, amount, nonce, ref: r, signature: sign(from, text) };
};
const txs = [
  user(KIND_POLICY, alice, carol, 2n * QOR, 1n),
  user(KIND_TRANSFER, alice, bob, QOR / 2n, 2n, ref),
  user(KIND_FREEZE, carol, alice, 0n, 0n),
  user(KIND_EXIT, bob, dave, QOR / 5n, 0n),
];
const start = new RollupState(rollup);
const salt = keccak256(stringToHex("salt"));
const draft = draftBatch(start.clone(), rules, { index: 0n, inboxStart: 4n, inbox, txs, salt, maxTxs: 16, time: TIME, blind: nextBlind });
if (draft.rejected.length) throw new Error(`rejected: ${draft.rejected.map((r) => r.reason).join("; ")}`);
const header = finishHeader(draft, keccak256(stringToHex("sealed")));

/** A lying batch: the given steps, under the honest header's fields. */
function lyingBatch(steps: Step[]) {
  const leaves = steps.map((s, i) => stepLeaf(s, i));
  const plaintext = encodePlaintext(steps);
  const h = {
    ...header,
    ...steps[steps.length - 1]!.post,
    transitionsRoot: transitionsRoot(leaves),
    txCount: steps.length,
    inboxEnd: 4n + BigInt(steps.length),
    plaintextHash: plaintextHash(salt, plaintext),
  };
  const verdict = checkBatch({ state: start, rules, header: h, salt, plaintext, inbox: (i) => inbox.find((e) => e.index === i) });
  if (verdict.kind !== "challengeTransition") throw new Error(`expected a transition challenge, got ${verdict.kind}`);
  return { header: h, verdict };
}

// Lie 1: the deposit credited, then alice's forced exit treated as a no-op.
const s1 = new RollupState(rollup);
const credited = s1.applyInbox(inbox[0]!, TIME, keccak256(stringToHex("blind lie")), rules);
const noop: Step = {
  tx: { ...inbox[1]!, kind: KIND_FORCED, inner: KIND_EXIT, to: dave, amount: QOR, account: alice, index: 5n },
  body: inboxBody(KIND_FORCED, 5n),
  txHash: inboxTxHash(5n),
  pre: s1.opening(),
  post: s1.opening(),
  payTo: ZERO_ADDRESS,
  payAmount: 0n,
  created: false,
  blind: ZERO32,
  first: s1.proof(alice),
};
const forcedInbox = (i: bigint) =>
  i === 5n ? ({ kind: KIND_FORCED, index: 5n, account: alice, inner: KIND_EXIT, to: dave, amount: QOR, nonce: 0n, data: ZERO32, time: 0n } as InboxEntry) : inbox.find((e) => e.index === i);
const lie1Steps = [credited, noop];
const lie1Leaves = lie1Steps.map((s, i) => stepLeaf(s, i));
const lie1Plain = encodePlaintext(lie1Steps);
const lie1Header = {
  ...header,
  ...noop.post,
  transitionsRoot: transitionsRoot(lie1Leaves),
  txCount: 2,
  inboxEnd: 6n,
  plaintextHash: plaintextHash(salt, lie1Plain),
};
const v1 = checkBatch({ state: start, rules, header: lie1Header, salt, plaintext: lie1Plain, inbox: forcedInbox });
if (v1.kind !== "challengeTransition") throw new Error(`expected a transition challenge, got ${v1.kind}`);

// Lie 2: alice's deposit credited to bob, whom its commitment does not name.
const s2 = new RollupState(rollup);
const toBob = s2.applyInbox({ ...inbox[0]!, data: commitment(bob, saltA), opening: { recipient: bob, salt: saltA } }, TIME, nextBlind(), rules);
const lie2 = lyingBatch([toBob]);

const bigints = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
const proofJson = (a: { account: Address; balance: bigint; nonce: bigint; blind: Hex; policy: Policy; siblings: Hex[] }) => ({
  ...bigints(a),
  policy: bigints(a.policy),
});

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
    policy: policyText(rollup, alice, 2n * QOR, carol, 1n),
    freeze: guardText(rollup, KIND_FREEZE, carol, alice, 0n),
    unfreeze: guardText(rollup, KIND_UNFREEZE, carol, alice, 1n),
    cancel: guardText(rollup, KIND_CANCEL, carol, alice, 2n),
    batch: batchText(rollup, header),
    attest: attestText(rollup, bob, 12n, stateDigest(opening), keccak256(stringToHex("data"))),
    alarm: alarmText(rollup, alice, 12n, 2, 9n),
    resume: resumeText(rollup, bob, 3n),
    veto: vetoText(rollup, carol, 17n),
    signin: signinText(rollup, alice, 1_795_200_000n),
    promise: promiseText(rollup, carol, keccak256(stringToHex("tx")), bob, QOR, 7n, 1_795_100_000n),
    takeover: takeoverText(rollup, bob, 3n),
    demand: demandText(rollup, carol, 12n, keccak256(stringToHex("data"))),
  },
  hashes: {
    reference: ref,
    commitment: commitment(alice, saltA),
    saltA,
    inboxTx: inboxTxHash(4n),
    depositTx: depositTxHash(4n, alice, saltA),
    userTx: userTxHash(transfer, sig),
    policy: policyHash(policed),
    policed: bigints(policed),
    accountLeafAlice: accountLeaf(alice, QOR, 3n, keccak256(stringToHex("blind 0")), policyHash(policed)),
    emptyLeaf: accountLeaf(bob, 0n, 0n, keccak256(stringToHex("any")), ZERO32),
    genesis: GENESIS,
    state: stateDigest(opening),
    stateOpening: bigints(opening),
  },
  policySteps,
  smt: {
    root: tree.root(),
    bobSiblings: tree.siblings(bob),
    bob: { balance: "0", nonce: "1", blind: keccak256(stringToHex("bob's blind")) },
  },
  batch: {
    header: bigints(header),
    leaves: draft.leaves,
    salt,
    plaintext: draft.plaintext,
    proofs: { void: transitionProof(draft.leaves, 1), exit: transitionProof(draft.leaves, 6) },
    payouts: {
      void: { to: draft.steps[1]!.payTo, amount: draft.steps[1]!.payAmount.toString() },
      exit: { to: draft.steps[6]!.payTo, amount: draft.steps[6]!.payAmount.toString() },
    },
    guardianBlind: draft.steps[5]!.blind,
  },
  fraud: {
    forcedNoop: {
      transitionsRoot: lie1Header.transitionsRoot,
      postState: stateDigest(noop.post),
      opening: bigints(v1.opening),
      pre: bigints(v1.pre),
      post: bigints(v1.post),
      inboxIndex: v1.body.inboxIndex.toString(),
      first: proofJson(v1.first),
      reason: v1.reason,
    },
    badOpening: {
      transitionsRoot: lie2.header.transitionsRoot,
      postState: stateDigest(toBob.post),
      opening: bigints(lie2.verdict.opening),
      pre: bigints(lie2.verdict.pre),
      post: bigints(lie2.verdict.post),
      reason: lie2.verdict.reason,
    },
  },
};

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../../../vectors/core-v5.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(vectors, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(`wrote ${out}: ${draft.steps.length} transitions; "${v1.reason}"; "${lie2.verdict.reason}"`);
