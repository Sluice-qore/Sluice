export type Hex = `0x${string}`;
export type Address = Hex;

export const ZERO32: Hex = `0x${"0".repeat(64)}`;
export const ZERO_ADDRESS: Address = `0x${"0".repeat(40)}`;
export const UQOR = 10n ** 12n;

export const KIND_DEPOSIT = 1;
export const KIND_TRANSFER = 2;
export const KIND_EXIT = 3;

export interface Account {
  balance: bigint;
  nonce: bigint;
  exitTotal: bigint;
}

export interface DepositTx {
  kind: typeof KIND_DEPOSIT;
  depositIndex: bigint;
  to: Address;
  amount: bigint;
}

export interface UserTx {
  kind: typeof KIND_TRANSFER | typeof KIND_EXIT;
  from: Address;
  /** Zero for exits. */
  to: Address;
  amount: bigint;
  nonce: bigint;
  signature: Hex;
}

export type RollupTx = DepositTx | UserTx;

export interface AccountProof {
  account: Address;
  balance: bigint;
  nonce: bigint;
  exitTotal: bigint;
  siblings: Hex[];
}

/** One applied transition, with what a challenge needs. */
export interface Step {
  tx: RollupTx;
  txHash: Hex;
  pre: Hex;
  post: Hex;
  /** Deposit: recipient at pre. Transfer or exit: sender at pre. */
  first: AccountProof;
  /** Transfer: recipient after the sender's update. */
  second?: AccountProof;
}

export interface BatchHeader {
  index: bigint;
  prevRoot: Hex;
  postRoot: Hex;
  transitionsRoot: Hex;
  txCount: number;
  depositsStart: bigint;
  depositsEnd: bigint;
  dataHash: Hex;
  plaintextHash: Hex;
}
