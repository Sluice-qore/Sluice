// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Adjudicator} from "./Adjudicator.sol";
import {PQC} from "./lib/PQC.sol";
import {Texts} from "./lib/Texts.sol";
import {Opening} from "./Types.sol";

/// @notice What the court needs from the governor that creates it.
interface IPromiseGovernor {
    function sequencer() external view returns (address);
    function keyHash(address account) external view returns (bytes32);
    function signingPrefix() external view returns (bytes memory);
    function adjudicator() external view returns (Adjudicator);
    function promiseBatch(uint64 b) external view returns (bytes32 transitionsRoot, uint32 txCount, uint64 submittedAt);
    function payPromise(address to, uint256 amount) external returns (uint256 claimId, uint256 paid);
}

/// @title PromiseCourt
/// @notice Settles the sequencer's signed promises to include a transfer (SPEC.md section 14). A
/// claim on a promise opens once its deadline has passed; anyone may answer it by showing the
/// transfer in a batch the promise allows; a claim nobody answers is paid from the sequencer's bond.
contract PromiseCourt {
    struct Claim {
        address to;
        uint8 status;
        uint64 batchIndex;
        uint64 by;
        uint64 deadline;
        uint256 amount;
        bytes32 txHash;
    }

    uint8 internal constant OPEN = 1;
    uint8 internal constant KEPT = 2;
    uint8 internal constant PAID = 3;

    IPromiseGovernor public immutable governor;
    uint64 public immutable answerWindow;

    mapping(bytes32 => Claim) public claims;

    event PromiseClaimed(bytes32 indexed id, bytes32 txHash, address to, uint256 amount, uint64 batchIndex, uint64 by, uint64 deadline);
    event PromiseKept(bytes32 indexed id, uint64 batchIndex);
    event PromiseBroken(bytes32 indexed id, uint256 claimId, uint256 paid);

    error TooEarly(uint64 by);
    error BadPromise();
    error AlreadyClaimed();
    error WrongKey();
    error BadSignature();
    error NotOpen();
    error NotKept();

    constructor(uint64 window) {
        governor = IPromiseGovernor(msg.sender);
        answerWindow = window;
    }

    function promiseId(bytes32 txHash, address to, uint256 amount, uint64 batchIndex, uint64 by)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(txHash, to, amount, batchIndex, by));
    }

    /// @notice Open a claim on a promise whose deadline has passed. Anyone may.
    function claimPromise(
        bytes32 txHash,
        address to,
        uint256 amount,
        uint64 batchIndex,
        uint64 by,
        bytes calldata pubkey,
        bytes calldata signature
    ) external returns (bytes32 id) {
        if (block.timestamp <= by) revert TooEarly(by);
        if (to == address(0) || amount == 0) revert BadPromise();
        id = promiseId(txHash, to, amount, batchIndex, by);
        if (claims[id].status != 0) revert AlreadyClaimed();
        if (keccak256(pubkey) != governor.keyHash(governor.sequencer())) revert WrongKey();
        bytes memory text = Texts.promiseText(address(governor), txHash, to, amount, batchIndex, by);
        if (!PQC.verify(pubkey, signature, bytes.concat(governor.signingPrefix(), text))) revert BadSignature();
        uint64 deadline = uint64(block.timestamp) + answerWindow;
        claims[id] = Claim(to, OPEN, batchIndex, by, deadline, amount, txHash);
        emit PromiseClaimed(id, txHash, to, amount, batchIndex, by, deadline);
    }

    /// @notice Show that the promise was kept: the transfer is a transition of a live batch no later
    /// than the promised one, submitted by the promised time.
    function answerPromise(bytes32 id, uint64 b, Opening calldata t) external {
        Claim storage c = claims[id];
        if (c.status != OPEN || block.timestamp > c.deadline) revert NotOpen();
        if (b > c.batchIndex || t.txHash != c.txHash) revert NotKept();
        (bytes32 root, uint32 txCount, uint64 submittedAt) = governor.promiseBatch(b);
        if (submittedAt > c.by || governor.adjudicator().openingRoot(t, txCount) != root) revert NotKept();
        c.status = KEPT;
        emit PromiseKept(id, b);
    }

    /// @notice Pay a promise nobody showed was kept, from the sequencer's bond. Anyone may.
    function settlePromise(bytes32 id) external returns (uint256 paid) {
        Claim storage c = claims[id];
        if (c.status != OPEN || block.timestamp <= c.deadline) revert NotOpen();
        c.status = PAID;
        uint256 claimId;
        (claimId, paid) = governor.payPromise(c.to, c.amount);
        emit PromiseBroken(id, claimId, paid);
    }
}
