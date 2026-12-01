// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQC} from "./lib/PQC.sol";
import {Texts} from "./lib/Texts.sol";
import {Batch} from "./Types.sol";

/// @notice What the operators contract reads from the governor that creates it.
interface IOperatorsGovernor {
    function escrow() external view returns (uint256);
    function hatchOpen() external view returns (bool);
    function hatchOpenedAt() external view returns (uint64);
    function keyHash(address account) external view returns (bytes32);
    function signingPrefix() external view returns (bytes memory);
    function batchCount() external view returns (uint64);
    function isFinal(uint64 b) external view returns (bool);
    function headInboxEnd() external view returns (uint64);
    function attestedCount() external view returns (uint64);
    function getBatch(uint64 b) external view returns (Batch memory);
    function recordAttest(uint64 b, address signer) external;
    function inboxLength() external view returns (uint256);
    function inbox(uint256 k)
        external
        view
        returns (address account, uint8 kind, uint8 inner, uint64 time, address to, uint64 nonce, uint256 amount, bytes32 data);
}

interface IOpenClaims {
    function openClaims(address operator) external view returns (uint256);
}

/// @title Operators
/// @notice The operators' bonds, who the active sequencer is, takeovers and withdrawals (SPEC.md
/// section 17). Created by ExitGovernor, which alone may record batches and vouches, slash, take
/// a broken promise from a bond, and close out at the hatch. Bonds taken leave to the governor.
contract Operators {
    IOperatorsGovernor public immutable governor;
    uint256 public immutable bondFloor;
    uint16 public immutable bondBps;
    uint64 public immutable takeoverDelay;
    uint64 public immutable slowPeriod;

    /// @notice The promise court, set once by the governor after it creates both.
    IOpenClaims public court;

    /// @notice The active sequencer: the one operator whose signature a batch needs.
    address public sequencer;
    /// @notice The first sequencer and every watcher.
    mapping(address => bool) public isOperator;
    address[] public operatorList;
    mapping(address => uint256) public bondOf;
    /// @notice When each operator was last replaced as the active sequencer.
    mapping(address => uint64) public replacedAt;
    /// @dev One more than the index of the last batch each operator signed or vouched for; 0 if none.
    mapping(address => uint64) internal lastBacked;
    /// @notice When each operator last signed or vouched for a batch; its bond stays a slowPeriod more.
    mapping(address => uint64) public lastBackedAt;
    /// @notice The number of takeovers so far.
    uint64 public era;
    /// @notice When the active sequencer took over; its silence counts from then at the earliest.
    uint64 public eraStart;
    /// @notice The last sequencer's bond, forfeited when the hatch opened, paying for each exit queued.
    uint256 public hatchPool;

    uint256 private locked = 1;

    event BondPosted(address indexed operator, address indexed from, uint256 amount, uint256 bond);
    event BondWithdrawn(address indexed operator, uint256 amount);
    event SequencerReplaced(uint64 indexed era, address indexed previous, address indexed operator, uint8 reason, uint256 fine);
    event Slashed(address indexed operator, uint256 amount);
    event HatchPoolFunded(address indexed sequencer, uint256 amount);
    event HatchRewardPaid(address indexed to, uint256 amount);

    error NotGovernor();
    error NotOperator(address account);
    error BadAmount();
    error BondTooLow(uint256 bond, uint256 minBond);
    error TakeoverNotDue();
    error BondLocked();
    error HatchIsOpen();
    error NoSuchBatch(uint64 index);
    error NothingToClaim();
    error WrongKey();
    error BadSignature();
    error CourtSet();
    error TransferFailed();
    error Reentrancy();

    modifier onlyGovernor() {
        if (msg.sender != address(governor)) revert NotGovernor();
        _;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(
        address first,
        address[] memory watchers,
        uint256 floor,
        uint16 bps,
        uint64 delay,
        uint64 slow,
        address payer
    ) payable {
        governor = IOperatorsGovernor(msg.sender);
        bondFloor = floor;
        bondBps = bps;
        takeoverDelay = delay;
        slowPeriod = slow;
        sequencer = first;
        isOperator[first] = true;
        operatorList.push(first);
        for (uint256 i; i < watchers.length; ++i) {
            if (isOperator[watchers[i]]) continue;
            isOperator[watchers[i]] = true;
            operatorList.push(watchers[i]);
        }
        if (msg.value > 0) {
            bondOf[first] = msg.value;
            emit BondPosted(first, payer, msg.value, msg.value);
        }
    }

    function setCourt(address c) external onlyGovernor {
        if (address(court) != address(0)) revert CourtSet();
        court = IOpenClaims(c);
    }

    /// @notice The bond an operator needs to sequence, vouch or take over: a floor, or a share of the
    /// escrow it guards, whichever is larger.
    function minBond() public view returns (uint256) {
        uint256 share = (governor.escrow() * bondBps) / 10_000;
        return share > bondFloor ? share : bondFloor;
    }

    function bonded(address operator) public view returns (bool) {
        return isOperator[operator] && bondOf[operator] >= minBond();
    }

    /// @notice How much more the escrow may take before the minimum bond passes the second-largest
    /// operator bond. Deposits stop there, so one operator can always sequence while another
    /// vouches or takes over; operators widen it by bonding more.
    function depositRoom() external view returns (uint256) {
        uint256 top;
        uint256 cover;
        for (uint256 i; i < operatorList.length; ++i) {
            uint256 b = bondOf[operatorList[i]];
            if (b > top) (top, cover) = (b, top);
            else if (b > cover) cover = b;
        }
        if (cover < bondFloor) return 0;
        if (bondBps == 0) return type(uint256).max;
        uint256 limit = (cover * 10_000) / bondBps;
        uint256 escrow = governor.escrow();
        return limit > escrow ? limit - escrow : 0;
    }

    function operatorCount() external view returns (uint256) {
        return operatorList.length;
    }

    /// @notice Add to an operator's bond. Anyone may pay.
    function postBond(address operator) external payable {
        if (msg.value == 0) revert BadAmount();
        if (!isOperator[operator]) revert NotOperator(operator);
        uint256 b = bondOf[operator] + msg.value;
        bondOf[operator] = b;
        emit BondPosted(operator, msg.sender, msg.value, b);
    }

    /// @notice Make another operator the active sequencer, when the active one has left an inbox
    /// entry waiting for takeoverDelay or is under the minimum bond. A silent sequencer pays the
    /// operator that replaces it. Anyone may relay the operator's signed takeover.
    function takeOver(address operator, bytes calldata pubkey, bytes calldata signature) external {
        if (governor.hatchOpen()) revert HatchIsOpen();
        address previous = sequencer;
        if (!isOperator[operator] || operator == previous) revert NotOperator(operator);
        uint256 min = minBond();
        if (bondOf[operator] < min) revert BondTooLow(bondOf[operator], min);
        uint8 reason = 2;
        uint256 fine;
        if (bondOf[previous] >= min) {
            uint64 next = governor.headInboxEnd();
            if (next >= governor.inboxLength()) revert TakeoverNotDue();
            (,,, uint64 waiting,,,,) = governor.inbox(next);
            uint64 since = waiting > eraStart ? waiting : eraStart;
            if (block.timestamp < since + takeoverDelay) revert TakeoverNotDue();
            reason = 1;
            fine = bondFloor / 10;
            if (fine > bondOf[previous]) fine = bondOf[previous];
            bondOf[previous] -= fine;
            bondOf[operator] += fine;
        }
        uint64 e = era;
        if (keccak256(pubkey) != governor.keyHash(operator)) revert WrongKey();
        bytes memory signed = bytes.concat(governor.signingPrefix(), Texts.takeover(address(governor), operator, e));
        if (!PQC.verify(pubkey, signature, signed)) revert BadSignature();
        replacedAt[previous] = uint64(block.timestamp);
        sequencer = operator;
        era = e + 1;
        eraStart = uint64(block.timestamp);
        emit SequencerReplaced(e + 1, previous, operator, reason, fine);
    }

    /// @notice Pay an operator its bond once nothing it signed or vouched for is likely to cost it:
    /// it was replaced, or the hatch opened, and it last signed or vouched for a batch, slowPeriod ago
    /// or more; every such batch is final or gone; and no claim on its promises is open. A batch
    /// stays open to conviction after that, but only the bonds still posted answer for it. Anyone
    /// may call it; the bond goes to the operator.
    function withdrawBond(address operator) external nonReentrant {
        uint64 since = replacedAt[operator];
        if (operator == sequencer) {
            if (!governor.hatchOpen()) revert BondLocked();
            since = governor.hatchOpenedAt();
        }
        uint64 backedAt = lastBackedAt[operator];
        if (backedAt > since) since = backedAt;
        uint64 last = lastBacked[operator];
        if (
            (since != 0 && block.timestamp < since + slowPeriod)
                || (last != 0 && last <= governor.batchCount() && !governor.isFinal(last - 1))
                || court.openClaims(operator) != 0
        ) revert BondLocked();
        uint256 amount = bondOf[operator];
        if (amount == 0) revert NothingToClaim();
        bondOf[operator] = 0;
        emit BondWithdrawn(operator, amount);
        (bool ok,) = operator.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice The governor records a batch: its signer is the active sequencer, which must be bonded.
    function signBatch(uint64 index) external onlyGovernor returns (address signer) {
        signer = sequencer;
        uint256 min = minBond();
        if (bondOf[signer] < min) revert BondTooLow(bondOf[signer], min);
        _back(signer, index);
    }

    /// @notice A bonded operator vouches that it opened and replayed the next batch, staking its bond:
    /// if the batch is proven wrong, before or after it is final, the bond is slashed with the
    /// signer's. Nobody vouches for a batch it signed. Anyone may relay the signed attestation.
    function attest(uint64 b, address signer, bytes calldata pubkey, bytes calldata signature) external {
        if (b != governor.attestedCount() || b >= governor.batchCount()) revert NoSuchBatch(b);
        Batch memory bt = governor.getBatch(b);
        if (!isOperator[signer] || signer == bt.signer) revert NotOperator(signer);
        uint256 min = minBond();
        if (bondOf[signer] < min) revert BondTooLow(bondOf[signer], min);
        if (keccak256(pubkey) != governor.keyHash(signer)) revert WrongKey();
        bytes memory text = Texts.attest(address(governor), signer, b, bt.postState, bt.dataHash);
        if (!PQC.verify(pubkey, signature, bytes.concat(governor.signingPrefix(), text))) revert BadSignature();
        _back(signer, b);
        governor.recordAttest(b, signer);
    }

    /// @notice A batch was proven wrong: the whole bonds of its signer and its voucher go to the governor.
    function slash(address signer, address voucher) external onlyGovernor returns (uint256 total) {
        total = _seize(signer);
        if (voucher != address(0) && voucher != signer) total += _seize(voucher);
        _toGovernor(total);
    }

    /// @notice A broken promise is paid from its signer's bond, as far as it goes.
    function take(address operator, uint256 amount) external onlyGovernor returns (uint256 taken) {
        uint256 b = bondOf[operator];
        taken = amount < b ? amount : b;
        bondOf[operator] = b - taken;
        _toGovernor(taken);
    }

    /// @notice The hatch opened: the last sequencer's bond pays whoever carries the accounts out.
    function closeOut() external onlyGovernor {
        address s = sequencer;
        uint256 b = bondOf[s];
        bondOf[s] = 0;
        hatchPool += b;
        emit HatchPoolFunded(s, b);
    }

    /// @notice Pays the caller of a hatch exit or refund for its gas, while the pool lasts.
    function rewardHatch(address to) external onlyGovernor {
        uint256 reward = bondFloor / 20;
        if (reward > hatchPool) reward = hatchPool;
        if (reward == 0) return;
        hatchPool -= reward;
        (bool ok,) = to.call{value: reward, gas: 30_000}("");
        if (!ok) {
            hatchPool += reward;
            return;
        }
        emit HatchRewardPaid(to, reward);
    }

    function _back(address operator, uint64 index) internal {
        if (index + 1 > lastBacked[operator]) lastBacked[operator] = index + 1;
        lastBackedAt[operator] = uint64(block.timestamp);
    }

    function _seize(address operator) internal returns (uint256 amount) {
        amount = bondOf[operator];
        if (amount == 0) return 0;
        bondOf[operator] = 0;
        emit Slashed(operator, amount);
    }

    function _toGovernor(uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = address(governor).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
