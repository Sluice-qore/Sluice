import { describe, expect, it } from "vitest";
import { bytesToHex, createPublicClient, encodeFunctionData, http, keccak256, parseAbi, stringToHex, toHex } from "viem";
import {
  accountLeaf,
  batchText,
  checkBatch,
  draftBatch,
  encodePlaintext,
  finishHeader,
  LINK_GAP,
  plaintextHash,
  pqKeyFromSeed,
  RollupState,
  signedBytes,
  signText,
  SparseMerkleTree,
  stateRootFrom,
  transferText,
  transitionLeaf,
  transitionsRoot,
  txHash,
  exitText,
} from "../src/index.js";
import type { Address, BatchHeader, DepositTx, Hex, Rules, Step, UserTx } from "../src/index.js";

const CHAIN = "qorechain-diana";
const rollup: Address = "0x1111111111111111111111111111111111111111";
const alice: Address = "0x00000000000000000000000000000000000a11ce";
const bob: Address = "0x0000000000000000000000000000000000000b0b";
const keys = { [alice]: pqKeyFromSeed(new Uint8Array(32).fill(1)), [bob]: pqKeyFromSeed(new Uint8Array(32).fill(2)) };
const rules: Rules = { rollup, chainId: CHAIN, boundKey: (a) => keys[a.toLowerCase() as Address]?.publicKey };
const QOR = 10n ** 18n;
const salt = keccak256(stringToHex("salt"));

const deposits: DepositTx[] = [
  { kind: 1, depositIndex: 0n, to: alice, amount: 10n * QOR },
  { kind: 1, depositIndex: 1n, to: bob, amount: 5n * QOR },
];
const queue = (i: bigint) => deposits[Number(i)];

function transfer(from: Address, to: Address, amount: bigint, nonce: bigint): UserTx {
  return { kind: 2, from, to, amount, nonce, signature: signText(keys[from]!, CHAIN, transferText(rollup, from, to, amount, nonce)) };
}

function exit(from: Address, amount: bigint, nonce: bigint): UserTx {
  return { kind: 3, from, to: "0x0000000000000000000000000000000000000000", amount, nonce, signature: signText(keys[from]!, CHAIN, exitText(rollup, from, amount, nonce)) };
}

function honest() {
  const state = new RollupState(rollup);
  const draft = draftBatch(state.clone(), rules, {
    index: 0n,
    depositsStart: 0n,
    deposits,
    txs: [transfer(alice, bob, 2n * QOR, 0n), exit(bob, 1n * QOR, 0n), transfer(alice, bob, 99n * QOR, 1n)],
    salt,
    maxTxs: 32,
  });
  return { state, draft, header: finishHeader(draft, "0xdeadbeef") };
}

/** Re-commit tampered steps so the header and plaintext stay self-consistent. */
function recommit(steps: Step[], header: BatchHeader): { header: BatchHeader; plaintext: Hex } {
  const leaves = steps.map((s, i) => transitionLeaf(i, txHash(rollup, s.tx), s.pre, s.post));
  const plaintext = encodePlaintext(steps);
  return {
    plaintext,
    header: {
      ...header,
      transitionsRoot: transitionsRoot(leaves),
      txCount: steps.length,
      postRoot: steps[steps.length - 1]!.post,
      plaintextHash: plaintextHash(salt, plaintext),
    },
  };
}

describe("state tree", () => {
  it("proves every account against the root", () => {
    const t = new SparseMerkleTree();
    expect(BigInt(t.root())).toBe(0n);
    const accts: Address[] = [alice, bob, "0xffffffffffffffffffffffffffffffffffffffff", "0x8000000000000000000000000000000000000001"];
    accts.forEach((a, i) => t.set(a, accountLeaf(a, BigInt(i + 1), 0n, 0n)));
    for (const [i, a] of accts.entries()) {
      expect(stateRootFrom(a, accountLeaf(a, BigInt(i + 1), 0n, 0n), t.siblings(a))).toBe(t.root());
    }
    const absent: Address = "0x0000000000000000000000000000000000000c0c";
    expect(stateRootFrom(absent, `0x${"0".repeat(64)}`, t.siblings(absent))).toBe(t.root());
  });
});

describe("batches", () => {
  it("drops invalid transactions and the watcher accepts the result", () => {
    const { state, draft, header } = honest();
    expect(draft.rejected.map((r) => r.reason)).toEqual(["amount exceeds balance"]);
    expect(draft.steps).toHaveLength(4);
    const v = checkBatch({ state, rules, header, salt, plaintext: draft.plaintext, deposit: queue });
    expect(v.kind).toBe("ok");
    if (v.kind === "ok") expect(v.next.root()).toBe(header.postRoot);
  });

  it("finds a wrong post root", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[3]!.post = keccak256(stringToHex("lie"));
    const c = recommit(steps, header);
    const v = checkBatch({ state, rules, header: c.header, salt, plaintext: c.plaintext, deposit: queue });
    expect(v.kind).toBe("challengeTransition");
    if (v.kind === "challengeTransition") {
      expect(v.reason).toBe("transition 3: wrong post root");
      expect(v.opening.index).toBe(3);
    }
  });

  it("finds a signature over a different amount", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    const t = steps[2]!.tx as UserTx;
    steps[2] = { ...steps[2]!, tx: { ...t, signature: signText(keys[alice]!, CHAIN, transferText(rollup, alice, bob, 3n * QOR, 0n)) } };
    const c = recommit(steps, header);
    const v = checkBatch({ state, rules, header: c.header, salt, plaintext: c.plaintext, deposit: queue });
    expect(v.kind).toBe("challengeTransition");
    if (v.kind === "challengeTransition") {
      expect(v.reason).toBe("transition 2: bad signature");
      expect(v.pubkey).toBe(bytesToHex(keys[alice]!.publicKey));
    }
  });

  it("finds a gap between transitions", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[2]!.pre = keccak256(stringToHex("gap"));
    const c = recommit(steps, header);
    const v = checkBatch({ state, rules, header: c.header, salt, plaintext: c.plaintext, deposit: queue });
    expect(v.kind === "challengeLink" && v.link).toBe(LINK_GAP);
  });

  it("finds a deposit that is not in the queue", () => {
    const { state, draft, header } = honest();
    const steps = draft.steps.map((s) => ({ ...s }));
    steps[1] = { ...steps[1]!, tx: { ...(steps[1]!.tx as DepositTx), amount: 50n * QOR } };
    const c = recommit(steps, header);
    const v = checkBatch({ state, rules, header: c.header, salt, plaintext: c.plaintext, deposit: queue });
    expect(v.kind === "challengeTransition" && v.reason).toBe("transition 1: deposit does not match the queue");
  });

  it("reports data that does not match its commitment as unavailable", () => {
    const { state, draft, header } = honest();
    const v = checkBatch({ state, rules, header, salt: keccak256("0x01"), plaintext: draft.plaintext, deposit: queue });
    expect(v.kind).toBe("unavailable");
  });

  it("reports an undecodable plaintext as a data challenge", () => {
    const { state, header } = honest();
    const plaintext: Hex = "0x1234";
    const v = checkBatch({ state, rules, header: { ...header, plaintextHash: plaintextHash(salt, plaintext) }, salt, plaintext, deposit: queue });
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
