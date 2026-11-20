import { accountLeaf, stateDigest, txHash, txText } from "./hashing.js";
import { verifyText } from "./mldsa.js";
import { SparseMerkleTree } from "./smt.js";
import { KIND_DEPOSIT, KIND_TRANSFER, UQOR, ZERO_ADDRESS } from "./types.js";
import type { Account, AccountProof, Address, Hex, InboxEntry, StateOpening, Step, UserTx } from "./types.js";

const MAX_U64 = 2n ** 64n - 1n;

export interface Rules {
  rollup: Address;
  chainId: string;
  minExit: bigint;
  /** The account's key as bound in the contract, or undefined if not bound. */
  boundKey(account: Address): Uint8Array | undefined;
}

export class InvalidTx extends Error {}

/** Why a transfer or exit breaks SPEC section 7, given the sender's state; null if it is valid. */
export function invalidReason(tx: UserTx, sender: Account, rules: Rules): string | null {
  if (tx.amount % UQOR !== 0n || BigInt(tx.to) === 0n) return "amount must be whole uqor, to a nonzero address";
  if (tx.kind === KIND_TRANSFER) {
    if (tx.amount <= 0n) return "amount must be positive";
    if (tx.to.toLowerCase() === tx.from.toLowerCase()) return "a transfer to oneself";
  } else if (tx.amount < rules.minExit) {
    return `an exit below the minimum of ${rules.minExit}`;
  }
  if (tx.nonce !== sender.nonce) return `nonce ${tx.nonce}, expected ${sender.nonce}`;
  if (tx.amount > sender.balance) return "amount exceeds balance";
  if (sender.nonce === MAX_U64) return "nonce exhausted";
  const key = rules.boundKey(tx.from);
  if (!key) return "sender has no bound key";
  if (!verifyText(key, rules.chainId, txText(rules.rollup, tx), tx.signature)) return "bad signature";
  return null;
}

/** The accounts, their tree, and the two totals: supply (all balances) and exited. */
export class RollupState {
  private accounts = new Map<string, Account>();
  private tree = new SparseMerkleTree();
  private supply = 0n;
  private exited = 0n;

  constructor(readonly rollup: Address) {}

  get(account: Address): Account {
    return this.accounts.get(account.toLowerCase()) ?? { balance: 0n, nonce: 0n };
  }

  opening(): StateOpening {
    return { accountsRoot: this.tree.root(), supply: this.supply, exited: this.exited };
  }

  digest(): Hex {
    return stateDigest(this.opening());
  }

  proof(account: Address): AccountProof {
    return { account, ...this.get(account), siblings: this.tree.siblings(account) };
  }

  entries(): [Address, Account][] {
    return [...this.accounts].map(([k, v]) => [k as Address, { ...v }]);
  }

  clone(): RollupState {
    const s = new RollupState(this.rollup);
    s.accounts = new Map([...this.accounts].map(([k, v]) => [k, { ...v }]));
    s.tree = this.tree.clone();
    s.supply = this.supply;
    s.exited = this.exited;
    return s;
  }

  private put(account: Address, a: Account) {
    this.accounts.set(account.toLowerCase(), a);
    this.tree.set(account, accountLeaf(account, a.balance, a.nonce));
  }

  /** A deposit always credits its account. A forced exit takes effect only if its nonce and the balance allow. */
  applyInbox(entry: InboxEntry): Step {
    const pre = this.opening();
    const first = this.proof(entry.account);
    const a = this.get(entry.account);
    let payTo = ZERO_ADDRESS;
    let payAmount = 0n;
    if (entry.kind === KIND_DEPOSIT) {
      this.put(entry.account, { ...a, balance: a.balance + entry.amount });
      this.supply += entry.amount;
    } else if (entry.nonce === a.nonce && entry.amount <= a.balance && a.nonce !== MAX_U64) {
      this.put(entry.account, { balance: a.balance - entry.amount, nonce: a.nonce + 1n });
      this.supply -= entry.amount;
      this.exited += entry.amount;
      payTo = entry.to;
      payAmount = entry.amount;
    }
    return { tx: entry, txHash: txHash(this.rollup, entry), pre, post: this.opening(), payTo, payAmount, first };
  }

  applyUser(tx: UserTx, rules: Rules): Step {
    const sender = this.get(tx.from);
    const reason = invalidReason(tx, sender, rules);
    if (reason) throw new InvalidTx(reason);

    const pre = this.opening();
    const first = this.proof(tx.from);
    this.put(tx.from, { balance: sender.balance - tx.amount, nonce: sender.nonce + 1n });
    let second: AccountProof | undefined;
    let payTo = ZERO_ADDRESS;
    let payAmount = 0n;
    if (tx.kind === KIND_TRANSFER) {
      second = this.proof(tx.to);
      const r = this.get(tx.to);
      this.put(tx.to, { ...r, balance: r.balance + tx.amount });
    } else {
      this.supply -= tx.amount;
      this.exited += tx.amount;
      payTo = tx.to;
      payAmount = tx.amount;
    }
    return { tx, txHash: txHash(this.rollup, tx), pre, post: this.opening(), payTo, payAmount, first, second };
  }

  /** An empty proof slot for challenge calls that do not read it. */
  unusedProof(): AccountProof {
    return this.proof(ZERO_ADDRESS);
  }
}
