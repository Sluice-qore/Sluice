export type Hex = `0x${string}`;
export type Address = Hex;

export const ZERO32: Hex = `0x${"0".repeat(64)}`;
export const ZERO_ADDRESS: Address = `0x${"0".repeat(40)}`;
export const UQOR = 10n ** 12n;

export const KIND_DEPOSIT = 1;
export const KIND_TRANSFER = 2;
export const KIND_EXIT = 3;
export const KIND_FORCED = 4;
export const KIND_POLICY = 5;
export const KIND_FREEZE = 6;
export const KIND_UNFREEZE = 7;
export const KIND_CANCEL = 8;

export type UserKind =
  | typeof KIND_TRANSFER
  | typeof KIND_EXIT
  | typeof KIND_POLICY
  | typeof KIND_FREEZE
  | typeof KIND_UNFREEZE
  | typeof KIND_CANCEL;
export type GuardKind = typeof KIND_FREEZE | typeof KIND_UNFREEZE | typeof KIND_CANCEL;

export const isUserKind = (k: number): k is UserKind =>
  k === KIND_TRANSFER || k === KIND_EXIT || (k >= KIND_POLICY && k <= KIND_CANCEL);
export const isGuardKind = (k: number): k is GuardKind => k >= KIND_FREEZE && k <= KIND_CANCEL;

/** An account's rules (SPEC section 6). All zero is the default policy. */
export interface Policy {
  cap: bigint;
  allowance: bigint;
  last: bigint;
  guardian: Address;
  frozen: boolean;
  pending: boolean;
  pendingCap: bigint;
  pendingGuardian: Address;
  pendingAt: bigint;
}

export const DEFAULT_POLICY: Policy = {
  cap: 0n,
  allowance: 0n,
  last: 0n,
  guardian: ZERO_ADDRESS,
  frozen: false,
  pending: false,
  pendingCap: 0n,
  pendingGuardian: ZERO_ADDRESS,
  pendingAt: 0n,
};

export interface Account {
  balance: bigint;
  nonce: bigint;
  blind: Hex;
  policy: Policy;
}

/** What a state digest commits to (SPEC section 5). */
export interface StateOpening {
  accountsRoot: Hex;
  supply: bigint;
  exited: bigint;
}

/** A deposit or forced transaction queued in the contract's inbox (SPEC section 7). */
export interface InboxEntry {
  kind: typeof KIND_DEPOSIT | typeof KIND_FORCED;
  index: bigint;
  /** The depositor, or the forced transaction's signer. */
  account: Address;
  /** A forced transaction's kind; 0 for a deposit. */
  inner: number;
  to: Address;
  amount: bigint;
  nonce: bigint;
  /** A deposit's commitment, or a forced transfer's reference. */
  data: Hex;
  time: bigint;
  /** A deposit's opening, when the sequencer could decrypt it. Checked against the commitment before use. */
  opening?: { recipient: Address; salt: Hex };
}

export interface UserTx {
  kind: UserKind;
  from: Address;
  /** Transfer: the recipient. Exit: the payout destination. Policy: the new guardian. Guardian actions: the guarded account. */
  to: Address;
  /** Policy: the new cap. Guardian actions: 0. */
  amount: bigint;
  nonce: bigint;
  /** A transfer's reference (keccak256 of its text); zero otherwise. */
  ref: Hex;
  signature: Hex;
}

export type RollupTx = InboxEntry | UserTx;

export const isInbox = (tx: RollupTx): tx is InboxEntry => tx.kind === KIND_DEPOSIT || tx.kind === KIND_FORCED;

/** A transaction's fields as a fraud proof and the plaintext carry them (SPEC sections 9 and 11). */
export interface TxBody {
  kind: number;
  from: Address;
  to: Address;
  amount: bigint;
  nonce: bigint;
  ref: Hex;
  inboxIndex: bigint;
  signature: Hex;
  salt: Hex;
}

export interface AccountProof {
  account: Address;
  balance: bigint;
  nonce: bigint;
  blind: Hex;
  policy: Policy;
  siblings: Hex[];
}

/** One applied transition, with what a challenge needs. */
export interface Step {
  tx: RollupTx;
  body: TxBody;
  txHash: Hex;
  pre: StateOpening;
  post: StateOpening;
  payTo: Address;
  payAmount: bigint;
  /** Whether this transition created a leaf, and that leaf's blind (zero if it created none). */
  created: boolean;
  blind: Hex;
  /** Against pre: the signer, a deposit's recipient, or a guardian action's guarded account. */
  first: AccountProof;
  /** After the first update: a transfer's recipient, or a guardian action's guardian. */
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
  time: bigint;
  dataHash: Hex;
  plaintextHash: Hex;
}
