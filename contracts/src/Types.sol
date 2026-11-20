// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice What the sequencer signs and submits (SPEC.md section 8).
struct BatchHeader {
    uint64 index;
    bytes32 prevState;
    bytes32 accountsRoot;
    uint256 supply;
    uint256 exited;
    bytes32 transitionsRoot;
    uint32 txCount;
    uint64 inboxStart;
    uint64 inboxEnd;
    bytes32 dataHash;
    bytes32 plaintextHash;
}

/// @notice The batch fields a fraud check needs.
struct BatchView {
    bytes32 prevState;
    bytes32 postState;
    bytes32 transitionsRoot;
    uint32 txCount;
    uint64 inboxStart;
    uint64 inboxEnd;
}

/// @notice A transition leaf's fields and its proof against the batch's transitions root.
struct Opening {
    uint32 index;
    bytes32 txHash;
    bytes32 preState;
    bytes32 postState;
    address payTo;
    uint256 payAmount;
    bytes32[] proof;
}

/// @notice What a state digest commits to.
struct StateOpening {
    bytes32 accountsRoot;
    uint256 supply;
    uint256 exited;
}

/// @dev Inbox transitions use only inboxIndex; the contract supplies the entry itself.
/// Transfers and exits leave inboxIndex 0.
struct TxBody {
    uint8 kind;
    address from;
    address to;
    uint256 amount;
    uint64 nonce;
    uint64 inboxIndex;
    bytes signature;
}

struct AccountProof {
    address account;
    uint256 balance;
    uint64 nonce;
    bytes32[] siblings;
}

/// @dev The last five fields are the state after the transition and its payout.
struct PlainTransition {
    uint8 kind;
    address from;
    address to;
    uint256 amount;
    uint64 nonce;
    uint64 inboxIndex;
    bytes signature;
    bytes32 accountsRoot;
    uint256 supply;
    uint256 exited;
    address payTo;
    uint256 payAmount;
}

/// @notice An inbox entry as a fraud check sees it. Zeros when the index is out of range.
struct InboxView {
    uint8 kind;
    address account;
    address to;
    uint256 amount;
    uint64 nonce;
}

/// @notice What the governor knows that a transition check needs.
struct TransitionContext {
    address rollup;
    bytes signingPrefix;
    BatchView batch;
    InboxView entry;
    /// keyHash of the body's sender in the governor; 0 when unbound.
    bytes32 senderKeyHash;
    uint256 minExit;
}

/// @notice Why a batch was rejected. 0 means no fraud.
library Fraud {
    uint8 internal constant NONE = 0;
    uint8 internal constant INVALID_TX = 1;
    uint8 internal constant WRONG_POST_STATE = 2;
    uint8 internal constant BAD_START = 3;
    uint8 internal constant BAD_END = 4;
    uint8 internal constant BROKEN_CHAIN = 5;
    uint8 internal constant EMPTY_LEAF = 6;
    uint8 internal constant DATA_MISMATCH = 7;
    uint8 internal constant UNREVEALED = 8;
    uint8 internal constant WRONG_PAYOUT = 9;

    uint8 internal constant LINK_START = 1;
    uint8 internal constant LINK_END = 2;
    uint8 internal constant LINK_GAP = 3;
    uint8 internal constant LINK_EMPTY = 4;
}
