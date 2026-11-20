import { describe, expect, it } from "vitest";
import { bytesToHex, createPublicClient, encodeFunctionData, http, keccak256, parseAbi, stringToHex, toHex } from "viem";
import {
  accountLeaf,
  accountsRootFrom,
  batchText,
  checkBatch,
  draftBatch,
  encodePlaintext,
  exitText,
  finishHeader,
  KIND_DEPOSIT,
  KIND_FORCED_EXIT,
  plaintextHash,
  pqKeyFromSeed,
  RollupState,
  signedBytes,
  signText,
  SparseMerkleTree,
  stateDigest,
  stepLeaf,
  transferText,
  transitionsRoot,
  transitionsRootFrom,
  transitionLeaf,
  txHash,
} from "../src/index.js";
import type { Address, BatchHeader, Hex, InboxEntry, Rules, Step, UserTx } from "../src/index.js";

const CHAIN = "qorechain-diana";
const rollup: Address = "0x1111111111111111111111111111111111111111";
const alice: Address = "0x00000000000000000000000000000000000a11ce";
const bob: Address = "0x0000000000000000000000000000000000000b0b";
const dave: Address = "0x00000000000000000000000000000000000da7e0";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const keys = { [alice]: pqKeyFromSeed(new Uint8Array(32).fill(1)), [bob]: pqKeyFromSeed(new Uint8Array(32).fill(2)) };
const QOR = 10n ** 18n;
const rules: Rules = { rollup, chainId: CHAIN, minExit: QOR / 10n, boundKey: (a) => keys[a.toLowerCase() as Address]?.publicKey };
const salt = keccak256(stringToHex("salt"));

const inbox: InboxEntry[] = [
  { kind: KIND_DEPOSIT, index: 0n, account: alice, to: ZERO, amount: 10n * QOR, nonce: 0n, time: 0n },
  { kind: KIND_DEPOSIT, index: 1n, account: bob, to: ZERO, amount: 5n * QOR, nonce: 0n, time: 0n },
  { kind: KIND_FORCED_EXIT, index: 2n, account: alice, to: dave, amount: QOR, nonce: 0n, time: 0n },
];
const entry = (i: bigint) => inbox[Number(i)];

function transfer(from: Address, to: Address, amount: bigint, nonce: bigint): UserTx {
  return { kind: 2, from, to, amount, nonce, signature: signText(keys[from]!, CHAIN, transferText(rollup, from, to, amount, nonce)) };
}

function exit(from: Address, to: Address, amount: bigint, nonce: bigint): UserTx {
  return { kind: 3, from, to, amount, nonce, signature: signText(keys[from]!, CHAIN, exitText(rollup, from, to, amount, nonce)) };
}

/** A batch of two deposits and a forced exit, then a transfer, an exit to dave and an overdraft. */
function honest() {
  const state = new RollupState(rollup);
  const after = state.clone();
  const draft = draftBatch(after, rules, {
    index: 0n,
    inboxStart: 0n,
    inbox,
    txs: [transfer(alice, bob, 2n * QOR, 1n), exit(bob, dave, QOR, 0n), transfer(alice, bob, 99n * QOR, 2n)],
    salt,
    maxTxs: 16,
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

const check = (state: RollupState, header: BatchHeader, plaintext: Hex) =>
  checkBatch({ state, rules, header, salt, plaintext, inbox: entry });

describe("account tree", () => {
  it("proves every account against the root", () => {
    const t = new SparseMerkleTree();
    expect(BigInt(t.root())).toBe(0n);
    const accts: Address[] = [alice, bob, "0xffffffffffffffffffffffffffffffffffffffff", "0x8000000000000000000000000000000000000001"];
    accts.forEach((a, i) => t.set(a, accountLeaf(a, BigInt(i + 1), 0n)));
    for (const [i, a] of accts.entries()) {
      expect(accountsRootFrom(a, accountLeaf(a, BigInt(i + 1), 0n), t.siblings(a))).toBe(t.root());
    }
    const absent: Address = "0x0000000000000000000000000000000000000c0c";
    expect(accountsRootFrom(absent, `0x${"0".repeat(64)}`, t.siblings(absent))).toBe(t.root());
  });
});

describe("batches", () => {
  it("drops invalid transactions, and the watcher accepts the result and finds both payouts", () => {
    const { state, draft, header } = honest();
    expect(draft.rejected.map((r) => r.reason)).toEqual(["amount exceeds balance"]);
    expect(draft.steps).toHaveLength(5);
    expect(header.supply + header.exited).toBe(15n * QOR);
    expect(header.exited).toBe(2n * QOR);
    const v = check(state, header, draft.plaintext);
    expect(v.kind).toBe("ok");
    if (v.kind !== "ok") return;
    expect(v.next.digest()).toBe(stateDigest(header));
    expect(v.payouts.map((p) => [p.index, p.payTo.toLowerCase(), p.payAmount])).toEqual([
      [2, dave, QOR],
      [4, dave, QOR],
    ]);
    const p = v.payouts[1]!;
    const leaf = transitionLeaf(p.index, p.txHash, p.preState, p.postState, p.payTo, p.payAmount);
    expect(transitionsRootFrom(leaf, p.index, p.proof)).toBe(header.transitionsRoot);
  });

  it("finds a minted balance", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[4] = { ...steps[4]!, post: { ...steps[4]!.post, accountsRoot: keccak256(stringToHex("minted")) } };
    const c = recommit(steps, header);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 4: wrong state or payout");
  });

  it("finds totals that balance but are wrong", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    const post = steps[4]!.post;
    steps[4] = { ...steps[4]!, post: { ...post, supply: post.supply + QOR, exited: post.exited - QOR } };
    const c = recommit(steps, header);
    expect(c.header.supply + c.header.exited).toBe(header.supply + header.exited);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.opening.index).toBe(4);
  });

  it("finds a payout sent somewhere else", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[4] = { ...steps[4]!, payTo: bob };
    const c = recommit(steps, header);
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 4: wrong state or payout");
  });

  it("finds a signature over a different amount", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.slice(0, 4).map((s) => ({ ...s }));
    const forged: UserTx = { ...(steps[3]!.tx as UserTx), signature: signText(keys[alice]!, CHAIN, transferText(rollup, alice, bob, 3n * QOR, 1n)) };
    steps[3] = { ...steps[3]!, tx: forged, txHash: txHash(rollup, forged) };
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
    const real = draftBatch(state.clone(), rules, { index: 0n, inboxStart: 0n, inbox, txs: [], salt, maxTxs: 16 });
    const f = real.steps[2]!;
    const ignored = [real.steps[0]!, real.steps[1]!, { ...f, post: f.pre, payTo: ZERO, payAmount: 0n }];
    const c = recommit(ignored, finishHeader(real, "0xdeadbeef"));
    const v = check(state, c.header, c.plaintext);
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 2: wrong state or payout");
  });

  it("finds a user transaction where an inbox entry must be", () => {
    const { after, header } = honest();
    const next: InboxEntry = { kind: KIND_DEPOSIT, index: 3n, account: bob, to: ZERO, amount: QOR, nonce: 0n, time: 0n };
    const lie = after.clone();
    const steps = [lie.applyUser(transfer(alice, bob, QOR, 2n), rules), lie.applyInbox(next)];
    const c = recommit(steps, { ...header, index: 1n, prevState: after.digest(), inboxStart: 3n, inboxEnd: 4n });
    const v = checkBatch({ state: after, rules, header: c.header, salt, plaintext: c.plaintext, inbox: (i) => (i === 3n ? next : entry(i)) });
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
