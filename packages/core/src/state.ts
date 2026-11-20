import { accountLeaf, txHash, txText } from "./hashing.js";
import { verifyText } from "./mldsa.js";
import { SparseMerkleTree } from "./smt.js";
import { KIND_EXIT, KIND_TRANSFER, UQOR, ZERO_ADDRESS } from "./types.js";
import type { Account, AccountProof, Address, DepositTx, Hex, Step, UserTx } from "./types.js";

const MAX_U64 = 2n ** 64n - 1n;

export interface Rules {
  rollup: Address;
  chainId: string;
  /** The account's key as bound in the contract, or undefined if not bound. */
  boundKey(account: Address): Uint8Array | undefined;
}

export class InvalidTx extends Error {}

/** Why a transfer or exit breaks SPEC section 6, given the sender's state; null if it is valid. */
export function invalidReason(tx: UserTx, sender: Account, rules: Rules): string | null {
  if (tx.amount <= 0n || tx.amount % UQOR !== 0n) return "amount must be a positive whole number of uqor";
  if (tx.kind === KIND_TRANSFER && (tx.to.toLowerCase() === tx.from.toLowerCase() || BigInt(tx.to) === 0n)) {
    return "bad recipient";
  }
  if (tx.nonce !== sender.nonce) return `nonce ${tx.nonce}, expected ${sender.nonce}`;
  if (tx.amount > sender.balance) return "amount exceeds balance";
  if (sender.nonce === MAX_U64) return "nonce exhausted";
  const key = rules.boundKey(tx.from);
  if (!key) return "sender has no bound key";
  if (!verifyText(key, rules.chainId, txText(rules.rollup, tx), tx.signature)) return "bad signature";
  return null;
}

export class RollupState {
  private accounts = new Map<string, Account>();
  private tree = new SparseMerkleTree();

  constructor(readonly rollup: Address) {}

  get(account: Address): Account {
    return this.accounts.get(account.toLowerCase()) ?? { balance: 0n, nonce: 0n, exitTotal: 0n };
  }

  root(): Hex {
    return this.tree.root();
  }

  proof(account: Address): AccountProof {
    const a = this.get(account);
    return { account, ...a, siblings: this.tree.siblings(account) };
  }

  entries(): [Address, Account][] {
    return [...this.accounts].map(([k, v]) => [k as Address, { ...v }]);
  }

  clone(): RollupState {
    const s = new RollupState(this.rollup);
    s.accounts = new Map([...this.accounts].map(([k, v]) => [k, { ...v }]));
    s.tree = this.tree.clone();
    return s;
  }

  private put(account: Address, a: Account) {
    this.accounts.set(account.toLowerCase(), a);
    this.tree.set(account, accountLeaf(account, a.balance, a.nonce, a.exitTotal));
  }

  applyDeposit(tx: DepositTx): Step {
    const pre = this.root();
    const first = this.proof(tx.to);
    const a = this.get(tx.to);
    this.put(tx.to, { ...a, balance: a.balance + tx.amount });
    return { tx, txHash: txHash(this.rollup, tx), pre, post: this.root(), first };
  }

  applyUser(tx: UserTx, rules: Rules): Step {
    const sender = this.get(tx.from);
    const reason = invalidReason(tx, sender, rules);
    if (reason) throw new InvalidTx(reason);

    const pre = this.root();
    const first = this.proof(tx.from);
    this.put(tx.from, {
      balance: sender.balance - tx.amount,
      nonce: sender.nonce + 1n,
      exitTotal: tx.kind === KIND_EXIT ? sender.exitTotal + tx.amount : sender.exitTotal,
    });
    let second: AccountProof | undefined;
    if (tx.kind === KIND_TRANSFER) {
      second = this.proof(tx.to);
      const r = this.get(tx.to);
      this.put(tx.to, { ...r, balance: r.balance + tx.amount });
    }
    return { tx, txHash: txHash(this.rollup, tx), pre, post: this.root(), first, second };
  }

  /** An empty proof slot for challenge calls that do not read it. */
  unusedProof(): AccountProof {
    return this.proof(ZERO_ADDRESS);
  }
}
