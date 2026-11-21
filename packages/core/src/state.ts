import { accountLeaf, commitment, inboxBody, isDefaultPolicy, policyHash, stateDigest, txHash, txText, userBody } from "./hashing.js";
import { verifyText } from "./mldsa.js";
import { change, clearPending, settle, spend } from "./policies.js";
import { SparseMerkleTree } from "./smt.js";
import {
  DEFAULT_POLICY,
  isGuardKind,
  isUserKind,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_FORCED,
  KIND_FREEZE,
  KIND_POLICY,
  KIND_TRANSFER,
  KIND_UNFREEZE,
  UQOR,
  ZERO32,
  ZERO_ADDRESS,
} from "./types.js";
import type { Account, AccountProof, Address, Hex, InboxEntry, Policy, StateOpening, Step, TxBody, UserTx } from "./types.js";

const MAX_U64 = 2n ** 64n - 1n;
const MAX_U256 = 2n ** 256n - 1n;

const lc = (a: Address) => a.toLowerCase() as Address;
const same = (a: Address, b: Address) => lc(a) === lc(b);

export interface Rules {
  rollup: Address;
  chainId: string;
  minExit: bigint;
  policyDelay: bigint;
  /** The account's key as bound in the contract, or undefined if not bound. */
  boundKey(account: Address): Uint8Array | undefined;
}

export class InvalidTx extends Error {}

export const isEmptyAccount = (a: Account) => a.balance === 0n && a.nonce === 0n && isDefaultPolicy(a.policy);

/** The rules of SPEC section 8 that need no state. */
export function staticReason(tx: UserTx, rules: Rules): string | null {
  const refless = BigInt(tx.ref) === 0n;
  if (tx.kind === KIND_TRANSFER) {
    if (same(tx.from, tx.to)) return "a transfer to oneself";
    if (BigInt(tx.to) === 0n) return "a transfer to the zero address";
    if (tx.amount === 0n || tx.amount % UQOR !== 0n) return "the amount must be positive whole uqor";
    return null;
  }
  if (!refless) return "only a transfer carries a reference";
  if (tx.kind === KIND_EXIT) {
    if (BigInt(tx.to) === 0n) return "an exit to the zero address";
    if (tx.amount < rules.minExit) return `an exit below the minimum of ${rules.minExit}`;
    if (tx.amount % UQOR !== 0n) return "the amount must be whole uqor";
    return null;
  }
  if (same(tx.from, tx.to)) return "an account cannot be its own guardian";
  if (tx.kind === KIND_POLICY) return tx.amount % UQOR !== 0n ? "the cap must be whole uqor" : null;
  return tx.amount !== 0n ? "a guardian action carries no amount" : null;
}

/** The accounts, their tree, and the two totals: supply (all balances) and exited. */
export class RollupState {
  private accounts = new Map<string, Account>();
  private tree = new SparseMerkleTree();
  private supply = 0n;
  private exited = 0n;

  constructor(readonly rollup: Address) {}

  get(account: Address): Account {
    const a = this.accounts.get(lc(account));
    return a ? { ...a, policy: { ...a.policy } } : { balance: 0n, nonce: 0n, blind: ZERO32, policy: { ...DEFAULT_POLICY } };
  }

  opening(): StateOpening {
    return { accountsRoot: this.tree.root(), supply: this.supply, exited: this.exited };
  }

  digest(): Hex {
    return stateDigest(this.opening());
  }

  proof(account: Address): AccountProof {
    return { account: lc(account), ...this.get(account), siblings: this.tree.siblings(account) };
  }

  entries(): [Address, Account][] {
    return [...this.accounts].map(([k, v]) => [k as Address, { ...v, policy: { ...v.policy } }]);
  }

  clone(): RollupState {
    const s = new RollupState(this.rollup);
    s.accounts = new Map([...this.accounts].map(([k, v]) => [k, { ...v, policy: { ...v.policy } }]));
    s.tree = this.tree.clone();
    s.supply = this.supply;
    s.exited = this.exited;
    return s;
  }

  /** An empty proof slot for challenge calls that do not read it. */
  unusedProof(): AccountProof {
    return this.proof(ZERO_ADDRESS);
  }

  private put(account: Address, a: Account) {
    this.accounts.set(lc(account), a);
    this.tree.set(account, accountLeaf(account, a.balance, a.nonce, a.blind, policyHash(a.policy)));
  }

  /**
   * Why `tx` is invalid at batch time `now`, or null. A forced transaction's signature was checked
   * on chain when it was queued, so `signed` is false for it.
   */
  reason(tx: UserTx, now: bigint, rules: Rules, signed: boolean): string | null {
    const s = staticReason(tx, rules);
    if (s) return s;
    const sender = this.get(tx.from);
    if (tx.nonce !== sender.nonce) return `nonce ${tx.nonce}, expected ${sender.nonce}`;
    if (sender.nonce === MAX_U64) return "nonce exhausted";
    if (signed) {
      const key = rules.boundKey(tx.from);
      if (!key) return "the signer has no bound key";
      if (!verifyText(key, rules.chainId, txText(rules.rollup, tx), tx.signature)) return "bad signature";
    }
    if (tx.kind === KIND_TRANSFER || tx.kind === KIND_EXIT) {
      if (tx.amount > sender.balance) return "the amount exceeds the balance";
      if (!spend(sender.policy, tx.amount, now)) {
        return settle(sender.policy, now).frozen ? "the account is frozen" : "the amount is over the account's spending cap";
      }
      if (tx.kind === KIND_TRANSFER && this.get(tx.to).balance > MAX_U256 - tx.amount) return "the recipient's balance would overflow";
    }
    if (isGuardKind(tx.kind) && !same(settle(this.get(tx.to).policy, now).guardian, tx.from)) return "not the account's guardian";
    return null;
  }

  /** Applies a valid transaction in the order the Adjudicator walks it. Only the last update can create a leaf. */
  private exec(tx: UserTx, now: bigint, blind: Hex, rules: Rules) {
    let payTo = ZERO_ADDRESS;
    let payAmount = 0n;
    if (isGuardKind(tx.kind)) {
      const first = this.proof(tx.to);
      const t = this.get(tx.to);
      this.put(tx.to, { ...t, policy: guardEffect(tx.kind, t.policy, now) });
      const second = this.proof(tx.from);
      const g = this.get(tx.from);
      const created = isEmptyAccount(g);
      this.put(tx.from, { ...g, nonce: g.nonce + 1n, blind: created ? blind : g.blind });
      return { first, second, payTo, payAmount, created };
    }

    const first = this.proof(tx.from);
    const f = this.get(tx.from);
    let created = isEmptyAccount(f);
    let policy = f.policy;
    let balance = f.balance;
    if (tx.kind === KIND_TRANSFER || tx.kind === KIND_EXIT) {
      policy = spend(policy, tx.amount, now)!;
      balance -= tx.amount;
    } else {
      policy = change(policy, tx.amount, lc(tx.to), now, rules.policyDelay);
    }
    this.put(tx.from, { balance, nonce: f.nonce + 1n, blind: created ? blind : f.blind, policy });

    let second: AccountProof | undefined;
    if (tx.kind === KIND_TRANSFER) {
      second = this.proof(tx.to);
      const r = this.get(tx.to);
      created = isEmptyAccount(r);
      this.put(tx.to, { ...r, balance: r.balance + tx.amount, blind: created ? blind : r.blind });
    } else if (tx.kind === KIND_EXIT) {
      this.supply -= tx.amount;
      this.exited += tx.amount;
      payTo = tx.to;
      payAmount = tx.amount;
    }
    return { first, second, payTo, payAmount, created };
  }

  /**
   * The proofs a challenger supplies to show that `tx` is invalid: the Adjudicator walks the
   * transaction until a rule fails, and each proof is taken where the walk reads it.
   */
  challengeProofs(tx: UserTx, now: bigint): { first: AccountProof; second: AccountProof } {
    const unused = this.unusedProof();
    if (isGuardKind(tx.kind)) {
      const first = this.proof(tx.to);
      const s = this.clone();
      const t = s.get(tx.to);
      s.put(tx.to, { ...t, policy: guardEffect(tx.kind, t.policy, now) });
      return { first, second: s.proof(tx.from) };
    }
    return { first: this.proof(tx.from), second: unused };
  }

  applyUser(tx: UserTx, now: bigint, blind: Hex, rules: Rules): Step {
    const why = this.reason(tx, now, rules, true);
    if (why) throw new InvalidTx(why);
    const pre = this.opening();
    const r = this.exec(tx, now, blind, rules);
    const body = userBody(tx);
    return {
      tx,
      body,
      txHash: txHash(this.rollup, tx, body),
      pre,
      post: this.opening(),
      payTo: r.payTo,
      payAmount: r.payAmount,
      created: r.created,
      blind: r.created ? blind : ZERO32,
      first: r.first,
      second: r.second,
    };
  }

  /**
   * A deposit credits the recipient its opening names, if the opening matches the commitment;
   * otherwise it is void and refunded. A forced transaction takes effect if it is valid now.
   */
  applyInbox(entry: InboxEntry, now: bigint, blind: Hex, rules: Rules): Step {
    const pre = this.opening();
    const unused = this.unusedProof();
    let body: TxBody;
    let first = unused;
    let second: AccountProof | undefined;
    let payTo = ZERO_ADDRESS;
    let payAmount = 0n;
    let created = false;
    if (entry.kind === KIND_DEPOSIT) {
      const o = entry.opening;
      if (o && BigInt(o.recipient) !== 0n && commitment(o.recipient, o.salt) === entry.data) {
        body = inboxBody(KIND_DEPOSIT, entry.index, lc(o.recipient), o.salt);
        first = this.proof(o.recipient);
        const r = this.get(o.recipient);
        created = isEmptyAccount(r);
        this.put(o.recipient, { ...r, balance: r.balance + entry.amount, blind: created ? blind : r.blind });
        this.supply += entry.amount;
      } else {
        body = inboxBody(KIND_DEPOSIT, entry.index);
        this.exited += entry.amount;
        payTo = entry.account;
        payAmount = entry.amount;
      }
    } else {
      body = inboxBody(KIND_FORCED, entry.index);
      const inner = innerTx(entry);
      if (inner && this.reason(inner, now, rules, false) === null) {
        const r = this.exec(inner, now, blind, rules);
        ({ first, second, payTo, payAmount, created } = r);
      } else if (inner) {
        ({ first, second } = this.challengeProofs(inner, now));
      }
    }
    return {
      tx: entry,
      body,
      txHash: txHash(this.rollup, entry, body),
      pre,
      post: this.opening(),
      payTo,
      payAmount,
      created,
      blind: created ? blind : ZERO32,
      first,
      second,
    };
  }
}

/** A guardian action's effect on the guarded account's policy, after settling it. */
function guardEffect(kind: number, p: Policy, now: bigint): Policy {
  const q = settle(p, now);
  if (kind === KIND_FREEZE) return { ...q, frozen: true };
  if (kind === KIND_UNFREEZE) return { ...q, frozen: false };
  return clearPending(q);
}

/** The signed transaction a forced inbox entry carries; undefined if its kind is not a user kind. */
export function innerTx(entry: InboxEntry): UserTx | undefined {
  if (entry.kind !== KIND_FORCED || !isUserKind(entry.inner)) return undefined;
  return { kind: entry.inner, from: entry.account, to: entry.to, amount: entry.amount, nonce: entry.nonce, ref: entry.data, signature: "0x" };
}
