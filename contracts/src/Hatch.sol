// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Adjudicator} from "./Adjudicator.sol";
import {Hashing} from "./lib/Hashing.sol";
import {AccountProof, Batch} from "./Types.sol";

/// @notice What the hatch reads from, and asks of, the governor that creates it.
interface IHatchGovernor {
    function hatchOpen() external view returns (bool);
    function batchCount() external view returns (uint64);
    function attestedCount() external view returns (uint64);
    function headInboxEnd() external view returns (uint64);
    function isFinal(uint64 b) external view returns (bool);
    function getBatch(uint64 b) external view returns (Batch memory);
    function inboxLength() external view returns (uint256);
    function inbox(uint256 k)
        external
        view
        returns (address account, uint8 kind, uint8 inner, uint64 time, address to, uint64 nonce, uint256 amount, bytes32 data);
    function closeByHatch() external;
    function queueByHatch(address to, uint256 amount, address caller, uint64 batches) external returns (uint256 claimId);
}

/// @title Hatch
/// @notice The escape hatch (SPEC.md section 15). It opens when every operator has stopped, or when
/// the governor convicts a batch that lied about the state; the hatch state is always one a bonded
/// operator other than its signer vouched for. Then every account leaves with its whole balance in
/// the hatch state, paid to itself, and every deposit no standing batch took is refunded, all
/// through the governor's queue and budget. A conviction while the hatch is open moves the hatch
/// state back, and accounts exit again from there. Deployed just before its ExitGovernor, whose
/// address it is given and whose constructor checks it; only that governor records the hatch state.
contract Hatch {
    IHatchGovernor public immutable governor;
    Adjudicator public immutable adjudicator;
    uint64 public immutable hatchDelay;

    /// @notice How many batches stand under the hatch state; the newest holds it.
    uint64 public batches;
    /// @notice Deposits from this inbox index on are refunded.
    uint64 public inboxEnd;
    /// @notice The accounts root of the hatch state; zero if no batch stood.
    bytes32 public root;
    /// @notice The hatch state, by its `batches`, each account last exited from; 0 if none.
    mapping(address => uint64) public exitedAt;
    mapping(uint256 => bool) public refunded;

    event HatchOpened(uint64 batches, uint64 inboxEnd, bytes32 accountsRoot);
    event HatchExitQueued(uint256 indexed claimId, address indexed account);
    event DepositRefunded(uint256 indexed claimId, uint64 indexed inboxIndex);

    error NotGovernor();
    error HatchIsOpen();
    error HatchNotOpen();
    error HatchNotDue();
    error NotFinal(uint64 index);
    error NothingToClaim();
    error ProofMismatch();
    error NoSuchEntry(uint64 inboxIndex);

    /// @param gov The address the governor will be deployed at, from the deployer's next nonce.
    constructor(address gov, uint64 delay, Adjudicator adj) {
        governor = IHatchGovernor(gov);
        hatchDelay = delay;
        adjudicator = adj;
    }

    /// @notice Close the rollup when no operator has taken an inbox entry for hatchDelay and the
    /// newest vouched batch is final. The governor drops the batches nobody vouched for, and the
    /// last sequencer's bond pays for carrying the accounts out. Anyone may call it.
    function open() external {
        if (governor.hatchOpen()) revert HatchIsOpen();
        uint64 next = governor.headInboxEnd();
        if (next >= governor.inboxLength()) revert HatchNotDue();
        (,,, uint64 time,,,,) = governor.inbox(next);
        if (block.timestamp < time + hatchDelay) revert HatchNotDue();
        uint64 n = governor.attestedCount();
        if (n > 0 && !governor.isFinal(n - 1)) revert NotFinal(n - 1);
        governor.closeByHatch();
    }

    /// @notice Record the hatch state at the newest batch left standing, when the hatch opens or a
    /// conviction moves it back. Only the governor.
    function closeAt() external {
        if (msg.sender != address(governor)) revert NotGovernor();
        uint64 n = governor.batchCount();
        bytes32 r = n == 0 ? bytes32(0) : governor.getBatch(n - 1).accountsRoot;
        uint64 end = governor.headInboxEnd();
        batches = n;
        inboxEnd = end;
        root = r;
        emit HatchOpened(n, end, r);
    }

    /// @notice Queue an account's whole balance in the hatch state, paid to the account itself. Its
    /// policy does not apply: the money can only go to the account's own address. The caller is
    /// paid from the hatch pool.
    function hatchExit(AccountProof calldata p) external returns (uint256 claimId) {
        if (!governor.hatchOpen()) revert HatchNotOpen();
        uint64 n = batches;
        if (exitedAt[p.account] == n || p.balance == 0) revert NothingToClaim();
        if (adjudicator.accountsRootOf(p) != root) revert ProofMismatch();
        exitedAt[p.account] = n;
        claimId = governor.queueByHatch(p.account, p.balance, msg.sender, n);
        emit HatchExitQueued(claimId, p.account);
    }

    /// @notice Queue the refund of a deposit no standing batch consumed. The caller is paid from
    /// the hatch pool.
    function refundDeposit(uint64 k) external returns (uint256 claimId) {
        if (!governor.hatchOpen()) revert HatchNotOpen();
        if (k < inboxEnd || k >= governor.inboxLength()) revert NoSuchEntry(k);
        (address account, uint8 kind,,,,, uint256 amount,) = governor.inbox(k);
        if (kind != Hashing.KIND_DEPOSIT || refunded[k]) revert NothingToClaim();
        refunded[k] = true;
        claimId = governor.queueByHatch(account, amount, msg.sender, 0);
        emit DepositRefunded(claimId, k);
    }
}
