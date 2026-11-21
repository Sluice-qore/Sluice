// Writes vectors/fuzz-v4.bin, which git does not track: random batches this library builds, and
// random lies in them. contracts/test/Differential.t.sol makes each Adjudicator.checkTransition
// call recorded here and checks it reaches this library's verdict: no fraud in an honest
// transition, fraud in a lying one, and INVALID_TX where this library found the transaction
// invalid. Signatures are real here; the contract side accepts any, so the two are compared on
// state, policies, deposits, payouts and blinds. FUZZ_SEED and FUZZ_SCENARIOS vary the run.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, encodeAbiParameters, encodeFunctionData, hexToBytes, keccak256, stringToHex, toHex } from "viem";
import {
  adjudicatorAbi,
  checkBatch,
  commitment,
  depositTxHash,
  draftBatch,
  encodePlaintext,
  headerState,
  InvalidTx,
  isUserKind,
  KIND_CANCEL,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_FORCED,
  KIND_FREEZE,
  KIND_POLICY,
  KIND_TRANSFER,
  KIND_UNFREEZE,
  plaintextHash,
  pqKeyFromSeed,
  RollupState,
  signText,
  stateDigest,
  transitionLeaf,
  transitionProof,
  transitionsRoot,
  txHash,
  userBody,
  userText,
  ZERO32,
  ZERO_ADDRESS,
} from "../src/index.js";
import type { Address, BatchHeader, Hex, InboxEntry, Rules, Step, UserKind, UserTx } from "../src/index.js";

const chainId = "qorechain-diana";
const rollup: Address = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const alice: Address = "0x00000000000000000000000000000000000a11ce";
const bob: Address = "0x0000000000000000000000000000000000000b0b";
const carol: Address = "0xca11000000000000000000000000000000000000";
const dave: Address = "0x00000000000000000000000000000000000da7e0";
const people = [alice, bob, carol];
const QOR = 10n ** 18n;
const UQOR = 10n ** 12n;
const DELAY = 86_400n;
const MAX_TXS = 16;

const seed = Number(process.env.FUZZ_SEED ?? 1);
const scenarios = Number(process.env.FUZZ_SCENARIOS ?? 24);

/** mulberry32: a small seeded generator, so a run can be repeated from its seed. */
let s = seed >>> 0;
function rand(): number {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (n: number) => Math.floor(rand() * n);
const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
const chance = (p: number) => rand() < p;
const qor = (tenths: number) => (BigInt(tenths) * QOR) / 10n;
const random32 = (): Hex => keccak256(toHex(`${seed}:${rand()}:${rand()}`));

const key = (name: string) => pqKeyFromSeed(new TextEncoder().encode(name.padEnd(32, ".")));
const keys: Record<Address, ReturnType<typeof key>> = { [alice]: key("alice"), [bob]: key("bob"), [carol]: key("carol") };
const rules: Rules = { rollup, chainId, minExit: QOR / 10n, policyDelay: DELAY, boundKey: (a) => keys[a.toLowerCase() as Address]?.publicKey };
const prefix = stringToHex(`qorechain-msg-v1|${chainId}|`);

function signed(kind: UserKind, from: Address, to: Address, amount: bigint, nonce: bigint, ref: Hex = ZERO32): UserTx {
  return { kind, from, to, amount, nonce, ref, signature: signText(keys[from]!, chainId, userText(rollup, kind, from, to, amount, nonce, ref)) };
}

/** A random user transaction against the pending state, sometimes invalid on purpose. */
function randomTx(pending: RollupState): UserTx {
  const from = pick(people);
  const a = pending.get(from);
  const nonce = chance(0.08) ? a.nonce + 1n : a.nonce;
  const r = rand();
  if (r < 0.35) {
    const to = chance(0.05) ? from : pick(people.filter((p) => p !== from));
    const amount = chance(0.15) ? a.balance + UQOR : qor(1 + int(25));
    return signed(KIND_TRANSFER, from, to, amount, nonce, chance(0.3) ? random32() : ZERO32);
  }
  if (r < 0.55) return signed(KIND_EXIT, from, pick([dave, ...people]), chance(0.1) ? QOR / 20n : qor(1 + int(20)), nonce);
  if (r < 0.7) {
    const cap = chance(0.3) ? 0n : qor(2 + int(40));
    const guardian = chance(0.3) ? ZERO_ADDRESS : pick(people.filter((p) => p !== from));
    return signed(KIND_POLICY, from, guardian, cap, nonce);
  }
  const kind = pick([KIND_FREEZE, KIND_UNFREEZE, KIND_CANCEL] as const);
  return signed(kind, from, pick(people.filter((p) => p !== from)), 0n, nonce);
}

/** n random transactions, and how many of them are valid in turn. */
function randomTxs(state: RollupState, time: bigint, n: number): { txs: UserTx[]; valid: number } {
  const pending = state.clone();
  const txs: UserTx[] = [];
  let valid = 0;
  for (let i = 0; i < n; i++) {
    const tx = randomTx(pending);
    txs.push(tx);
    try {
      pending.applyUser(tx, time, random32(), rules);
      valid += 1;
    } catch (e) {
      if (!(e instanceof InvalidTx)) throw e;
    }
  }
  return { txs, valid };
}

interface Case {
  call: Hex;
  expect: number;
  note: string;
}
const NONE = 0;
const INVALID = 1;
const ANY_FRAUD = 255;
const cases: Case[] = [];

/** The checkTransition call a watcher makes against transition i of a batch, with the governor's context. */
function call(
  inbox: InboxEntry[],
  header: BatchHeader,
  v: { opening: unknown; pre: unknown; post: unknown; body: Step["body"]; first: unknown; second: unknown; pubkey: Hex },
): Hex {
  const e = inbox[Number(v.body.inboxIndex)];
  const entry = e
    ? { kind: e.kind, inner: e.inner, account: e.account, to: e.to, amount: e.amount, nonce: e.nonce, data: e.data }
    : { kind: 0, inner: 0, account: ZERO_ADDRESS, to: ZERO_ADDRESS, amount: 0n, nonce: 0n, data: ZERO32 };
  const key = rules.boundKey(v.body.from);
  const ctx = {
    rollup,
    signingPrefix: prefix,
    batch: {
      prevState: header.prevState,
      postState: stateDigest(headerState(header)),
      transitionsRoot: header.transitionsRoot,
      txCount: header.txCount,
      inboxStart: header.inboxStart,
      inboxEnd: header.inboxEnd,
      time: header.time,
    },
    entry,
    senderKeyHash: key ? keccak256(key) : ZERO32,
    minExit: rules.minExit,
    policyDelay: DELAY,
  };
  return encodeFunctionData({
    abi: adjudicatorAbi,
    functionName: "checkTransition",
    args: [ctx, v.opening, v.pre, v.post, v.body, v.first, v.second, v.pubkey] as never,
  });
}

/** The steps' leaves as a watcher rebuilds them from the plaintext: each pre is the previous post. */
function rebuild(prev: Hex, steps: Step[], salt: Hex, index: bigint, inboxStart: bigint, inboxEnd: bigint, time: bigint) {
  let pre = prev;
  const leaves = steps.map((st, i) => {
    const post = stateDigest(st.post);
    const leaf = transitionLeaf(i, st.txHash, pre, post, st.payTo, st.payAmount, st.blind);
    pre = post;
    return leaf;
  });
  const plaintext = encodePlaintext(steps);
  const last = steps[steps.length - 1]!.post;
  const header: BatchHeader = {
    index,
    prevState: prev,
    accountsRoot: last.accountsRoot,
    supply: last.supply,
    exited: last.exited,
    transitionsRoot: transitionsRoot(leaves),
    txCount: steps.length,
    inboxStart,
    inboxEnd,
    time,
    dataHash: ZERO32,
    plaintextHash: plaintextHash(salt, plaintext),
  };
  return { header, plaintext, leaves };
}

/** Lies a sequencer could tell about transition i, each a copy of the honest steps with one change. */
function lies(steps: Step[], rejected: UserTx[], i: number, after: RollupState): { name: string; steps: Step[] }[] {
  const st = steps[i]!;
  const out: { name: string; steps: Step[] }[] = [];
  const swap = (name: string, changed: Step) => out.push({ name, steps: steps.map((x, j) => (j === i ? changed : x)) });
  swap("a wrong accounts root", { ...st, post: { ...st.post, accountsRoot: random32() } });
  swap("a supply off by 1 uqor", { ...st, post: { ...st.post, supply: st.post.supply + UQOR } });
  if (st.payAmount > 0n) {
    swap("a payout sent elsewhere", { ...st, payTo: pick([dave, ...people].filter((p) => p !== st.payTo)) });
    swap("a payout off by 1 uqor", { ...st, payAmount: st.payAmount + UQOR });
  } else {
    swap("a payout from nowhere", { ...st, payTo: dave, payAmount: QOR / 10n });
  }
  swap(st.created ? "a different blind" : "a blind where no leaf was created", { ...st, blind: random32() });
  if (st.body.kind === KIND_FORCED && stateDigest(st.post) !== stateDigest(st.pre)) {
    swap("a forced transaction treated as a no-op", { ...st, post: st.pre, payTo: ZERO_ADDRESS, payAmount: 0n, blind: ZERO32 });
  }
  if (st.body.kind === KIND_DEPOSIT && st.body.to !== ZERO_ADDRESS) {
    const other = pick(people.filter((p) => p !== st.body.to));
    const txHash = depositTxHash(st.body.inboxIndex, other, st.body.salt);
    swap("a deposit credited to someone its commitment does not name", { ...st, txHash, body: { ...st.body, to: other } });
  }
  const bad = rejected[0];
  if (bad && steps.length < MAX_TXS) {
    const body = userBody(bad);
    const end = steps[steps.length - 1]!.post;
    const noop: Step = { tx: bad, body, txHash: txHash(rollup, bad, body), pre: end, post: end, payTo: ZERO_ADDRESS, payAmount: 0n, created: false, blind: ZERO32, first: after.unusedProof() };
    out.push({ name: "an invalid transaction included", steps: [...steps, noop] });
  }
  return out;
}

const t0 = Date.now();
for (let n = 0; n < scenarios; n++) {
  const state = new RollupState(rollup);
  const inbox: InboxEntry[] = [];
  let time = 1_795_000_000n + BigInt(int(1_000_000));
  let index = 0n;
  const queue = (e: Omit<InboxEntry, "index" | "time">) => {
    const full = { ...e, index: BigInt(inbox.length), time } as InboxEntry;
    inbox.push(full);
    return full;
  };
  const deposit = (recipient: Address, amount: bigint, opens: boolean) => {
    const salt = random32();
    return queue({ kind: KIND_DEPOSIT, account: pick(people), inner: 0, to: ZERO_ADDRESS, amount, nonce: 0n, data: commitment(recipient, salt), opening: opens ? { recipient, salt } : undefined });
  };
  const run = (entries: InboxEntry[], txs: UserTx[]) => {
    const draft = draftBatch(state, rules, { index, inboxStart: entries[0]?.index ?? BigInt(inbox.length), inbox: entries, txs, salt: random32(), maxTxs: MAX_TXS, time, blind: random32 });
    index += 1n;
    return draft;
  };

  // Funding, then a few rounds of activity, so the tested batch starts from caps, guardians, freezes and waiting changes.
  run(people.map((p) => deposit(p, qor(20 + int(80)), true)), []);
  for (let round = int(3); round >= 0; round--) {
    time += BigInt(int(Number(DELAY) * 2));
    const { txs, valid } = randomTxs(state, time, 2 + int(8));
    if (valid > 0) run([], txs);
  }

  time += BigInt(1 + int(Number(DELAY)));
  const before = state.clone();
  const entries: InboxEntry[] = [];
  for (let k = 1 + int(4); k > 0; k--) {
    if (chance(0.5)) entries.push(deposit(pick(people), qor(1 + int(30)), chance(0.8)));
    else {
      const tx = randomTx(before);
      entries.push(queue({ kind: KIND_FORCED, account: tx.from, inner: tx.kind, to: tx.to, amount: tx.amount, nonce: tx.nonce, data: tx.ref }));
    }
  }
  const salt = random32();
  const inboxStart = entries[0]?.index ?? BigInt(inbox.length);
  const draft = draftBatch(state, rules, {
    index,
    inboxStart,
    inbox: entries,
    txs: randomTxs(before, time, 3 + int(10)).txs,
    salt,
    maxTxs: MAX_TXS,
    time,
    blind: random32,
  });
  const inboxEnd = inboxStart + BigInt(entries.length);
  const header = { ...draft.header, dataHash: ZERO32 };
  const inboxOf = (k: bigint) => inbox[Number(k)];
  const honest = checkBatch({ state: before, rules, header, salt, plaintext: draft.plaintext, inbox: inboxOf });
  if (honest.kind !== "ok") throw new Error(`scenario ${n}: the library rejects its own batch: ${honest.reason}`);

  draft.steps.forEach((st, i) => {
    const pubkey = isUserKind(st.body.kind) ? bytesToHex(keys[st.body.from]!.publicKey) : "0x";
    const opening = {
      index: i,
      txHash: st.txHash,
      preState: stateDigest(st.pre),
      postState: stateDigest(st.post),
      payTo: st.payTo,
      payAmount: st.payAmount,
      blind: st.blind,
      proof: transitionProof(draft.leaves, i),
    };
    const v = { opening, pre: st.pre, post: st.post, body: st.body, first: st.first, second: st.second ?? before.unusedProof(), pubkey: pubkey as Hex };
    cases.push({ call: call(inbox, header, v), expect: NONE, note: `scenario ${n}, transition ${i} (kind ${st.body.kind}), honest` });
  });

  const i = int(draft.steps.length);
  for (const lie of lies(draft.steps, draft.rejected.map((r) => r.tx), i, state)) {
    const built = rebuild(header.prevState, lie.steps, salt, index, inboxStart, inboxEnd, time);
    const verdict = checkBatch({ state: before, rules, header: built.header, salt, plaintext: built.plaintext, inbox: inboxOf });
    if (verdict.kind !== "challengeTransition") throw new Error(`scenario ${n}, ${lie.name}: the library answers ${verdict.kind}`);
    const invalid = !verdict.reason.endsWith("wrong state, payout or blind");
    cases.push({
      call: call(inbox, built.header, verdict),
      expect: invalid ? INVALID : ANY_FRAUD,
      note: `scenario ${n}, ${lie.name} at transition ${i}: ${verdict.reason}`,
    });
  }
}

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../../../vectors/fuzz-v4.bin");
mkdirSync(dirname(out), { recursive: true });
const blob = encodeAbiParameters(
  [{ type: "bytes[]" }, { type: "uint8[]" }, { type: "string[]" }],
  [cases.map((c) => c.call), cases.map((c) => c.expect), cases.map((c) => c.note)],
);
writeFileSync(out, hexToBytes(blob));
const count = (e: number) => cases.filter((c) => c.expect === e).length;
console.log(`wrote ${out}: seed ${seed}, ${scenarios} scenarios, ${cases.length} calls (${count(NONE)} honest, ${count(INVALID)} invalid, ${count(ANY_FRAUD)} other lies) in ${Date.now() - t0} ms`);
