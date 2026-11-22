import { describe, expect, it } from "vitest";
import { bytesToHex, createPublicClient, encodeFunctionData, http, keccak256, parseAbi, stringToHex, toHex } from "viem";
import {
  accountLeaf,
  accountsRootFrom,
  batchText,
  checkBatch,
  commitment,
  depositTxHash,
  draftBatch,
  encodePlaintext,
  exitText,
  finishHeader,
  guardText,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_FORCED,
  KIND_FREEZE,
  KIND_POLICY,
  KIND_TRANSFER,
  plaintextHash,
  policyText,
  pqKeyFromSeed,
  referenceHash,
  RollupState,
  signedBytes,
  signText,
  SparseMerkleTree,
  stateDigest,
  stepLeaf,
  transferText,
  transitionLeaf,
  transitionsRoot,
  transitionsRootFrom,
  txHash,
  ZERO32,
} from "../src/index.js";
import type { Address, BatchHeader, Hex, InboxEntry, Rules, Step, UserTx } from "../src/index.js";

const CHAIN = "qorechain-diana";
const rollup: Address = "0x1111111111111111111111111111111111111111";
const alice: Address = "0x00000000000000000000000000000000000a11ce";
const bob: Address = "0x0000000000000000000000000000000000000b0b";
const carol: Address = "0xca11000000000000000000000000000000000000";
const dave: Address = "0x00000000000000000000000000000000000da7e0";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const keys = {
  [alice]: pqKeyFromSeed(new Uint8Array(32).fill(1)),
  [bob]: pqKeyFromSeed(new Uint8Array(32).fill(2)),
  [carol]: pqKeyFromSeed(new Uint8Array(32).fill(3)),
};
const QOR = 10n ** 18n;
const DELAY = 86_400n;
const T = 1_795_000_000n;
const rules: Rules = {
  rollup,
  chainId: CHAIN,
  minExit: QOR / 10n,
  policyDelay: DELAY,
  boundKey: (a) => keys[a.toLowerCase() as Address]?.publicKey,
};
const salt = keccak256(stringToHex("salt"));
let counter = 0;
const blind = () => keccak256(stringToHex(`blind ${counter++}`));

const deposit = (index: bigint, account: Address, amount: bigint, opened = true): InboxEntry => {
  const s = keccak256(stringToHex(`deposit ${index}`));
  return {
    kind: KIND_DEPOSIT,
    index,
    account,
    inner: 0,
    to: ZERO,
    amount,
    nonce: 0n,
    data: commitment(account, s),
    time: 0n,
    opening: opened ? { recipient: account, salt: s } : undefined,
  };
};
const forcedExit = (index: bigint, from: Address, to: Address, amount: bigint, nonce: bigint): InboxEntry => ({
  kind: KIND_FORCED,
  index,
  account: from,
  inner: KIND_EXIT,
  to,
  amount,
  nonce,
  data: ZERO32,
  time: 0n,
});

const inbox: InboxEntry[] = [deposit(0n, alice, 10n * QOR), deposit(1n, bob, 5n * QOR), forcedExit(2n, alice, dave, QOR, 0n)];
const entry = (i: bigint) => inbox[Number(i)];

const signed = (tx: Omit<UserTx, "signature">, text: string): UserTx => ({ ...tx, signature: signText(keys[tx.from]!, CHAIN, text) });
const transfer = (from: Address, to: Address, amount: bigint, nonce: bigint, reference = ""): UserTx => {
  const ref = referenceHash(reference);
  return signed({ kind: KIND_TRANSFER, from, to, amount, nonce, ref }, transferText(rollup, from, to, amount, nonce, ref));
};
const exit = (from: Address, to: Address, amount: bigint, nonce: bigint): UserTx =>
  signed({ kind: KIND_EXIT, from, to, amount, nonce, ref: ZERO32 }, exitText(rollup, from, to, amount, nonce));
const policy = (from: Address, cap: bigint, guardian: Address, nonce: bigint): UserTx =>
  signed({ kind: KIND_POLICY, from, to: guardian, amount: cap, nonce, ref: ZERO32 }, policyText(rollup, from, cap, guardian, nonce));
const freeze = (guardian: Address, account: Address, nonce: bigint): UserTx =>
  signed({ kind: KIND_FREEZE, from: guardian, to: account, amount: 0n, nonce, ref: ZERO32 }, guardText(rollup, KIND_FREEZE, guardian, account, nonce));

/** Two deposits and a forced exit, then a transfer with a reference, an exit to dave and an overdraft. */
function honest() {
  const state = new RollupState(rollup);
  const after = state.clone();
  const draft = draftBatch(after, rules, {
    index: 0n,
    inboxStart: 0n,
    inbox,
    txs: [transfer(alice, bob, 2n * QOR, 1n, "invoice 7"), exit(bob, dave, QOR, 0n), transfer(alice, bob, 99n * QOR, 2n)],
    salt,
    maxTxs: 16,
    time: T,
    blind,
  });
  return { state, after, draft, header: finishHeader(draft, "0xdeadbeef") };
}

/** Re-commit tampered steps so the header and plaintext stay self-consistent. */
function recommit(steps: Step[], header: BatchHeader): { header: BatchHeader; plaintext: Hex } {
  const plaintext = encodePlaintext(steps);
  const last = steps[steps.length - 1]!.post;
  return {
    plaintext,
    header: {
      ...header,
      ...last,
      transitionsRoot: transitionsRoot(steps.map((s, i) => stepLeaf(s, i))),
      txCount: steps.length,
      plaintextHash: plaintextHash(salt, plaintext),
    },
  };
}

const check = (state: RollupState, header: BatchHeader, plaintext: Hex, look = entry) =>
  checkBatch({ state, rules, header, salt, plaintext, inbox: look });

/** Draft a batch of user transactions on `state` at `time`; returns the rejections. */
const run = (state: RollupState, txs: UserTx[], time: bigint) =>
  draftBatch(state, rules, { index: 1n, inboxStart: 3n, inbox: [], txs, salt, maxTxs: 16, time, blind });

describe("account tree", () => {
  it("proves every account against the root, blinds and policies included", () => {
    const t = new SparseMerkleTree();
    expect(BigInt(t.root())).toBe(0n);
    const accts: Address[] = [alice, bob, "0xffffffffffffffffffffffffffffffffffffffff", "0x8000000000000000000000000000000000000001"];
    const leaf = (a: Address, i: number) => accountLeaf(a, BigInt(i + 1), 0n, keccak256(stringToHex(a)), i % 2 ? keccak256("0x01") : ZERO32);
    accts.forEach((a, i) => t.set(a, leaf(a, i)));
    for (const [i, a] of accts.entries()) expect(accountsRootFrom(a, leaf(a, i), t.siblings(a))).toBe(t.root());
    const absent: Address = "0x0000000000000000000000000000000000000c0c";
    expect(accountsRootFrom(absent, ZERO32, t.siblings(absent))).toBe(t.root());
  });
});

describe("batches", () => {
  it("drops invalid transactions, and the watcher accepts the result and finds both payouts", () => {
    const { state, draft, header } = honest();
    expect(draft.rejected.map((r) => r.reason)).toEqual(["the amount exceeds the balance"]);
    expect(draft.steps).toHaveLength(5);
    expect(header.supply + header.exited).toBe(15n * QOR);
    expect(header.exited).toBe(2n * QOR);
    expect(header.time).toBe(T);
    expect(draft.steps.map((s) => s.created)).toEqual([true, true, false, false, false]);
    const v = check(state, header, draft.plaintext);
    expect(v.kind).toBe("ok");
    if (v.kind !== "ok") return;
    expect(v.next.digest()).toBe(stateDigest(header));
    expect(v.payouts.map((p) => [p.opening.index, p.opening.payTo.toLowerCase(), p.opening.payAmount, p.from])).toEqual([
      [2, dave, QOR, alice],
      [4, dave, QOR, bob],
    ]);
    const p = v.payouts[1]!.opening;
    const leaf = transitionLeaf(p.index, p.txHash, p.preState, p.postState, p.payTo, p.payAmount, p.blind);
    expect(transitionsRootFrom(leaf, p.index, p.proof)).toBe(header.transitionsRoot);
  });

  it("finds a minted balance", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[4] = { ...steps[4]!, post: { ...steps[4]!.post, accountsRoot: keccak256(stringToHex("minted")) } };
    const c = recommit(steps, header);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 4: wrong state or blind");
  });

  it("finds a payout sent somewhere else", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[4] = { ...steps[4]!, payTo: bob };
    const c = recommit(steps, header);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 4: wrong payout");
    expect(v.kind === "challengeTransition" && v.payoutOnly).toBe(true);
  });

  it("follows past a batch once each lying payout in it is convicted, but never past a state lie", () => {
    const { state, draft, header } = honest();
    const payout = draft.steps.map((s) => ({ ...s }));
    payout[2] = { ...payout[2]!, payTo: carol };
    payout[4] = { ...payout[4]!, payTo: bob };
    const p = recommit(payout, header);
    const at = (convicted: number[]) =>
      checkBatch({ state, rules, header: p.header, salt, plaintext: p.plaintext, inbox: entry, convicted: (i) => convicted.includes(i) });
    const first = at([]);
    expect(first.kind === "challengeTransition" && first.opening.index).toBe(2);
    const second = at([2]);
    expect(second.kind === "challengeTransition" && second.payoutOnly && second.opening.index).toBe(4);
    const adopted = at([2, 4]);
    expect(adopted.kind).toBe("ok");
    if (adopted.kind !== "ok") return;
    expect(adopted.next.digest()).toBe(stateDigest(header));
    expect(adopted.payouts).toEqual([]);

    const minted = draft.steps.map((s) => ({ ...s }));
    minted[4] = { ...minted[4]!, post: { ...minted[4]!.post, accountsRoot: keccak256(stringToHex("minted")) } };
    const m = recommit(minted, header);
    const refused = checkBatch({ state, rules, header: m.header, salt, plaintext: m.plaintext, inbox: entry, convicted: () => true });
    expect(refused.kind === "challengeTransition" && !refused.payoutOnly).toBe(true);
  });

  it("finds a signature over a different amount", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.slice(0, 4).map((s) => ({ ...s }));
    const forged: UserTx = { ...(steps[3]!.tx as UserTx), signature: transfer(alice, bob, 3n * QOR, 1n, "invoice 7").signature };
    steps[3] = { ...steps[3]!, tx: forged, body: { ...steps[3]!.body, signature: forged.signature }, txHash: txHash(rollup, forged, steps[3]!.body) };
    const c = recommit(steps, header);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind).toBe("challengeTransition");
    if (v.kind === "challengeTransition") {
      expect(v.reason).toBe("transition 3: bad signature");
      expect(v.pubkey).toBe(bytesToHex(keys[alice]!.publicKey));
    }
  });

  it("finds a forced exit treated as a no-op", () => {
    const state = new RollupState(rollup);
    const real = draftBatch(state.clone(), rules, { index: 0n, inboxStart: 0n, inbox, txs: [], salt, maxTxs: 16, time: T, blind });
    const f = real.steps[2]!;
    const ignored = [real.steps[0]!, real.steps[1]!, { ...f, post: f.pre, payTo: ZERO, payAmount: 0n }];
    const c = recommit(ignored, finishHeader(real, "0xdeadbeef"));
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 2: wrong state or blind");
  });

  it("finds a user transaction where an inbox entry must be", () => {
    const { after, header } = honest();
    const next = deposit(3n, carol, QOR);
    const lie = after.clone();
    const steps = [lie.applyUser(transfer(alice, bob, QOR, 2n), T, blind(), rules), lie.applyInbox(next, T, blind(), rules)];
    const c = recommit(steps, { ...header, index: 1n, prevState: after.digest(), inboxStart: 3n, inboxEnd: 4n });
    const v = check(after, c.header, c.plaintext, (i) => (i === 3n ? next : entry(i)));
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 0: a user transaction where an inbox entry must be");
  });

  it("reports data that does not match its commitment as unavailable", () => {
    const { state, draft, header } = honest();
    const v = checkBatch({ state, rules, header, salt: keccak256("0x01"), plaintext: draft.plaintext, inbox: entry });
    expect(v.kind).toBe("unavailable");
  });

  it("reports an undecodable plaintext as a data challenge", () => {
    const { state, header } = honest();
    const plaintext: Hex = "0x1234";
    const v = check(state, { ...header, plaintextHash: plaintextHash(salt, plaintext) }, plaintext);
    expect(v.kind).toBe("challengeData");
  });
});

describe("private deposits", () => {
  it("refunds a deposit the sequencer cannot open", () => {
    const state = new RollupState(rollup);
    const after = state.clone();
    const sealed = deposit(0n, alice, 2n * QOR, false);
    const draft = draftBatch(after, rules, { index: 0n, inboxStart: 0n, inbox: [sealed], txs: [], salt, maxTxs: 16, time: T, blind });
    const s = draft.steps[0]!;
    expect([s.payTo, s.payAmount, s.post.supply, s.post.exited]).toEqual([alice, 2n * QOR, 0n, 2n * QOR]);
    const v = check(state, finishHeader(draft, "0xdeadbeef"), draft.plaintext, () => sealed);
    expect(v.kind === "ok" && v.payouts[0]!.from).toBe(alice);
  });

  it("finds a deposit credited to an account its commitment does not name", () => {
    const state = new RollupState(rollup);
    const real = deposit(0n, alice, 2n * QOR);
    const lie = state.clone();
    const toBob = lie.applyInbox({ ...real, data: commitment(bob, real.opening!.salt), opening: { recipient: bob, salt: real.opening!.salt } }, T, blind(), rules);
    expect(toBob.txHash).toBe(depositTxHash(0n, bob, real.opening!.salt));
    const c = recommit([toBob], { ...honest().header, inboxEnd: 1n });
    const v = check(state, c.header, c.plaintext, () => real);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 0: a deposit credited without an opening of its commitment");
  });
});

describe("blinded leaves", () => {
  it("finds a created leaf without a blind, and a blind where no leaf was created", () => {
    const { state, draft, header } = honest();
    const unblinded = draft.steps.map((s) => ({ ...s }));
    unblinded[0] = { ...unblinded[0]!, blind: ZERO32 };
    let c = recommit(unblinded, header);
    expect(check(state, c.header, c.plaintext).kind).toBe("challengeTransition");

    const stray = draft.steps.map((s) => ({ ...s }));
    stray[3] = { ...stray[3]!, blind: keccak256(stringToHex("stray")) };
    c = recommit(stray, header);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 3: wrong state or blind");
  });
});

describe("guarded accounts", () => {
  it("holds spending to the cap, and refills it over the hour", () => {
    const { after } = honest();
    const b = run(after, [policy(alice, QOR, carol, 2n), transfer(alice, bob, QOR / 2n, 3n), transfer(alice, bob, QOR, 4n)], T);
    expect(b.rejected.map((r) => r.reason)).toEqual(["the amount is over the account's spending cap"]);
    expect(after.get(alice).policy).toMatchObject({ cap: QOR, allowance: QOR / 2n, guardian: carol });
    const later = run(after, [transfer(alice, bob, QOR, 4n)], T + 3600n);
    expect(later.rejected).toEqual([]);
  });

  it("stops a frozen account, and a stranger cannot freeze", () => {
    const { after } = honest();
    run(after, [policy(alice, 0n, carol, 2n)], T);
    const b = run(after, [freeze(bob, alice, 1n), freeze(carol, alice, 0n), transfer(alice, bob, QOR, 3n)], T);
    expect(b.rejected.map((r) => r.reason)).toEqual(["not the account's guardian", "the account is frozen"]);
    expect(b.steps[0]!.created).toBe(true);
    expect(after.get(carol)).toMatchObject({ balance: 0n, nonce: 1n });
  });

  it("makes a loosening wait the policy delay", () => {
    const { after } = honest();
    run(after, [policy(alice, QOR, carol, 2n), policy(alice, 5n * QOR, carol, 3n)], T);
    expect(after.get(alice).policy).toMatchObject({ cap: QOR, pending: true, pendingCap: 5n * QOR, pendingAt: T + DELAY });
    expect(after.reason(transfer(alice, bob, 2n * QOR, 4n), T + 3600n, rules, true)).toBe("the amount is over the account's spending cap");
    // Raised, the allowance does not jump to the new cap: it refills toward it, at 5 QOR an hour.
    expect(after.reason(transfer(alice, bob, 2n * QOR, 4n), T + DELAY, rules, true)).toBe("the amount is over the account's spending cap");
    expect(run(after, [transfer(alice, bob, 2n * QOR, 4n)], T + DELAY + 720n).rejected).toEqual([]);
    expect(after.get(alice).policy).toMatchObject({ cap: 5n * QOR, allowance: 0n, pending: false });
  });

  it("finds a spend past the cap in a batch", () => {
    const { after } = honest();
    run(after, [policy(alice, QOR, carol, 2n), transfer(alice, bob, QOR, 3n)], T);
    const base = after.clone();
    // An hour later the transfer is within the cap; the batch claims it happened at T.
    const step = after.applyUser(transfer(alice, bob, QOR, 4n), T + 3600n, blind(), rules);
    const c = recommit([step], { ...honest().header, index: 2n, prevState: base.digest(), inboxStart: 3n, inboxEnd: 3n, time: T });
    const v = check(base, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 0: the amount is over the account's spending cap");
  });
});

// LIVE=1: checks a batch signature made here against QoreChain's real pqcVerify (eth_call only).
describe.skipIf(!process.env.LIVE)("live pqcVerify", () => {
  it("accepts a batch signature built by this library", async () => {
    const { draft } = honest();
    const header = finishHeader(draft, "0xdeadbeef");
    const key = keys[alice]!;
    const text = batchText(rollup, header);
    const sig = signText(key, CHAIN, text);
    const abi = parseAbi(["function pqcVerify(bytes,bytes,bytes) view returns (bool)"]);
    const client = createPublicClient({ transport: http("https://evm-testnet.qore.host") });
    const call = (msg: Uint8Array) =>
      client.call({ to: "0x0000000000000000000000000000000000000a01", data: encodeFunctionData({ abi, functionName: "pqcVerify", args: [bytesToHex(key.publicKey), sig, toHex(msg)] }) });
    expect((await call(signedBytes(CHAIN, text))).data).toBe(`0x${"0".repeat(63)}1`);
    expect((await call(signedBytes("qorechain-vladi", text))).data).toBe(`0x${"0".repeat(64)}`);
  });
});

