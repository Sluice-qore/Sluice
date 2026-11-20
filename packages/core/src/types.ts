export type Hex = `0x${string}`;
export type Address = Hex;

export const ZERO32: Hex = `0x${"0".repeat(64)}`;
export const ZERO_ADDRESS: Address = `0x${"0".repeat(40)}`;
export const UQOR = 10n ** 12n;

export const KIND_DEPOSIT = 1;
export const KIND_TRANSFER = 2;
export const KIND_EXIT = 3;
export const KIND_FORCED_EXIT = 4;

export interface Account {
  balance: bigint;
  nonce: bigint;
}

/** What a state digest commits to (SPEC section 5). */
export interface StateOpening {
  accountsRoot: Hex;
  supply: bigint;
  exited: bigint;
}

/** A deposit or forced exit queued in the contract's inbox (SPEC section 6). */
export interface InboxEntry {
  kind: typeof KIND_DEPOSIT | typeof KIND_FORCED_EXIT;
  index: bigint;
  account: Address;
  /** Forced exits: the payout destination. Zero for deposits. */
  to: Address;
  amount: bigint;
  /** Forced exits only. */
  nonce: bigint;
  time: bigint;
}

export interface UserTx {
  kind: typeof KIND_TRANSFER | typeof KIND_EXIT;
  from: Address;
  /** Transfer: the recipient. Exit: the payout destination. */
  to: Address;
  amount: bigint;
  nonce: bigint;
  signature: Hex;
}

export type RollupTx = InboxEntry | UserTx;

export const isInbox = (tx: RollupTx): tx is InboxEntry => tx.kind === KIND_DEPOSIT || tx.kind === KIND_FORCED_EXIT;

/** A transaction's fields as a fraud proof and the plaintext carry them (SPEC section 8). */
export interface TxBody {
  kind: number;
  from: Address;
  to: Address;
  amount: bigint;
  nonce: bigint;
  inboxIndex: bigint;
  signature: Hex;
}

export interface AccountProof {
  account: Address;
  balance: bigint;
  nonce: bigint;
  siblings: Hex[];
}

/** One applied transition, with what a challenge needs. */
export interface Step {
  tx: RollupTx;
  txHash: Hex;
  pre: StateOpening;
  post: StateOpening;
  payTo: Address;
  payAmount: bigint;
  /** Inbox: the entry's account at pre. Transfer or exit: the sender at pre. */
  first: AccountProof;
  /** Transfer: the recipient after the sender's update. */
  second?: AccountProof;
}

export interface BatchHeader {
  index: bigint;
  prevState: Hex;
  accountsRoot: Hex;
  supply: bigint;
  exited: bigint;
  transitionsRoot: Hex;
  txCount: number;
  inboxStart: bigint;
  inboxEnd: bigint;
  dataHash: Hex;
  plaintextHash: Hex;
}
