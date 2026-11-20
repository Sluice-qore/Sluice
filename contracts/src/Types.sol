// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice The batch fields a fraud check needs.
struct BatchView {
    bytes32 prevRoot;
    bytes32 postRoot;
    bytes32 transitionsRoot;
    uint32 txCount;
    uint64 depositsStart;
    uint64 depositsEnd;
}

struct Opening {
    uint32 index;
    bytes32 txHash;
    bytes32 preRoot;
    bytes32 postRoot;
    bytes32[] proof;
}

/// @dev Deposits leave from, nonce and signature empty; transfers and exits leave depositIndex 0.
struct TxBody {
    uint8 kind;
    address from;
    address to;
    uint256 amount;
    uint64 nonce;
    uint64 depositIndex;
    bytes signature;
}

struct AccountProof {
    address account;
    uint256 balance;
    uint64 nonce;
    uint256 exitTotal;
    bytes32[] siblings;
}

struct PlainTransition {
    uint8 kind;
    address from;
    address to;
    uint256 amount;
    uint64 nonce;
    uint64 depositIndex;
    bytes signature;
    bytes32 preRoot;
    bytes32 postRoot;
}

/// @notice What the governor knows that a transition check needs.
struct TransitionContext {
    address rollup;
    bytes signingPrefix;
    BatchView batch;
    /// The deposit queue entry at the body's depositIndex, or zeros when out of range.
    address depositTo;
    uint256 depositAmount;
    /// keyHash of the body's sender in the governor; 0 when unbound.
    bytes32 senderKeyHash;
}

/// @notice Why a batch was rejected. 0 means no fraud.
library Fraud {
    uint8 internal constant NONE = 0;
    uint8 internal constant INVALID_TX = 1;
    uint8 internal constant WRONG_POST_ROOT = 2;
    uint8 internal constant BAD_START = 3;
    uint8 internal constant BAD_END = 4;
    uint8 internal constant BROKEN_CHAIN = 5;
    uint8 internal constant EMPTY_LEAF = 6;
    uint8 internal constant DATA_MISMATCH = 7;
    uint8 internal constant UNREVEALED = 8;

    uint8 internal constant LINK_START = 1;
    uint8 internal constant LINK_END = 2;
    uint8 internal constant LINK_GAP = 3;
    uint8 internal constant LINK_EMPTY = 4;
}
