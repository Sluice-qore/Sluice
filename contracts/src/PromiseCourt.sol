// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Adjudicator} from "./Adjudicator.sol";
import {PQC} from "./lib/PQC.sol";
import {Texts} from "./lib/Texts.sol";
import {Batch, Opening} from "./Types.sol";

/// @notice What the court needs from the governor that creates it.
interface IPromiseGovernor {
    function keyHash(address account) external view returns (bytes32);
    function signingPrefix() external view returns (bytes memory);
    function adjudicator() external view returns (Adjudicator);
    function getBatch(uint64 b) external view returns (Batch memory);
    function payPromise(address operator, address to, uint256 amount) external returns (uint256 claimId, uint256 paid);
}

interface IOperatorSet {
    function isOperator(address account) external view returns (bool);
}

/// @title PromiseCourt
/// @notice Settles the operators' signed promises to include a transfer (SPEC.md section 14). A
/// claim on a promise opens once its deadline has passed; anyone may answer it by showing the
/// transfer in a batch the promise allows; a claim nobody answers is paid from the bond of the
/// operator that signed the promise.
contract PromiseCourt {
    struct Claim {
        address to;
        uint8 status;
        uint64 batchIndex;
        uint64 by;
        uint64 deadline;
        address sequencer;
        uint256 amount;
        bytes32 txHash;
    }

    uint8 internal constant OPEN = 1;
    uint8 internal constant KEPT = 2;
    uint8 internal constant PAID = 3;

    IPromiseGovernor public immutable governor;
    IOperatorSet public immutable operators;
    uint64 public immutable answerWindow;

    mapping(bytes32 => Claim) public claims;
    /// @notice Claims on each operator's promises not yet answered or paid. An operator cannot
    /// withdraw its bond while one is open.
    mapping(address => uint256) public openClaims;

    event PromiseClaimed(
        bytes32 indexed id,
        address indexed sequencer,
        bytes32 txHash,
        address to,
        uint256 amount,
        uint64 batchIndex,
        uint64 by,
        uint64 deadline
    );
    event PromiseKept(bytes32 indexed id, uint64 batchIndex);
    event PromiseBroken(bytes32 indexed id, uint256 claimId, uint256 paid);

    error TooEarly(uint64 by);
    error BadPromise();
    error AlreadyClaimed();
    error WrongKey();
    error BadSignature();
    error NotOpen();
    error NotKept();

    constructor(uint64 window, address operatorSet) {
        governor = IPromiseGovernor(msg.sender);
        operators = IOperatorSet(operatorSet);
        answerWindow = window;
    }

    function promiseId(address sequencer, bytes32 txHash, address to, uint256 amount, uint64 batchIndex, uint64 by)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(sequencer, txHash, to, amount, batchIndex, by));
    }

    /// @notice Open a claim on a promise whose deadline has passed. Anyone may.
    function claimPromise(
        address sequencer,
        bytes32 txHash,
        address to,
        uint256 amount,
        uint64 batchIndex,
        uint64 by,
        bytes calldata pubkey,
        bytes calldata signature
    ) external returns (bytes32 id) {
        if (block.timestamp <= by) revert TooEarly(by);
        if (to == address(0) || amount == 0 || !operators.isOperator(sequencer)) revert BadPromise();
        id = promiseId(sequencer, txHash, to, amount, batchIndex, by);
        if (claims[id].status != 0) revert AlreadyClaimed();
        if (keccak256(pubkey) != governor.keyHash(sequencer)) revert WrongKey();
        bytes memory text = Texts.promiseText(address(governor), sequencer, txHash, to, amount, batchIndex, by);
        if (!PQC.verify(pubkey, signature, bytes.concat(governor.signingPrefix(), text))) revert BadSignature();
        uint64 deadline = uint64(block.timestamp) + answerWindow;
        claims[id] = Claim(to, OPEN, batchIndex, by, deadline, sequencer, amount, txHash);
        openClaims[sequencer] += 1;
        emit PromiseClaimed(id, sequencer, txHash, to, amount, batchIndex, by, deadline);
    }

    /// @notice Show that the promise was kept: the transfer is a transition of a live batch no later
    /// than the promised one, submitted by the promised time, whoever signed it.
    function answerPromise(bytes32 id, uint64 b, Opening calldata t) external {
        Claim storage c = claims[id];
        if (c.status != OPEN || block.timestamp > c.deadline) revert NotOpen();
        if (b > c.batchIndex || t.txHash != c.txHash) revert NotKept();
        Batch memory bt = governor.getBatch(b);
        if (bt.submittedAt > c.by || governor.adjudicator().openingRoot(t, bt.txCount) != bt.transitionsRoot) revert NotKept();
        c.status = KEPT;
        openClaims[c.sequencer] -= 1;
        emit PromiseKept(id, b);
    }

    /// @notice Pay a promise nobody showed was kept, from its signer's bond. Anyone may.
    function settlePromise(bytes32 id) external returns (uint256 paid) {
        Claim storage c = claims[id];
        if (c.status != OPEN || block.timestamp <= c.deadline) revert NotOpen();
        c.status = PAID;
        openClaims[c.sequencer] -= 1;
        uint256 claimId;
        (claimId, paid) = governor.payPromise(c.sequencer, c.to, c.amount);
        emit PromiseBroken(id, claimId, paid);
    }
}
