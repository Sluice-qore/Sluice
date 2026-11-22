// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQKeys} from "./PQKeys.sol";
import {Texts} from "../lib/Texts.sol";

/// @title Governor
/// @notice Payouts that leave a contract no faster than a budget sized to its escrow allows, first
/// come first served, and that watchers can freeze with ML-DSA-87-signed alarms. One watcher can
/// freeze; lifting a freeze or dropping a claim takes a quorum. Inherit it, count incoming value
/// with `_addToEscrow`, and hand every payout to `_queuePayout`. See docs/GOVERNOR.md.
abstract contract Governor is PQKeys {
    struct Claim {
        address to;
        bool vetoed;
        uint256 amount;
        uint256 paid;
    }

    uint8 public constant REASON_INVARIANT = 1;
    uint8 public constant REASON_DATA_UNAVAILABLE = 2;
    uint8 public constant REASON_MANUAL = 3;

    uint8 public immutable resumeQuorum;
    uint64 public immutable freezeDuration;
    uint16 public immutable burstBps;
    uint16 public immutable refillBpsPerHour;
    /// @notice The budget treats the escrow as at least this much. A budget that shrank with the
    /// escrow would pay the last claims ever more slowly and never finish.
    uint256 public immutable budgetFloor;

    address[] public watchers;
    mapping(address => bool) public isWatcher;

    /// @notice Value held for payouts. Payouts leave from it.
    uint256 public escrow;

    Claim[] public claims;
    uint256 public queueHead;
    mapping(address => uint256) public owed;

    uint256 public tokens;
    uint64 public lastRefill;

    uint64 public frozenUntil;
    uint64 public freezeCount;
    mapping(address => uint64) public alarmSeq;

    uint256 private locked = 1;

    event PayoutQueued(uint256 indexed claimId, address indexed to, uint256 amount);
    event ExitPaid(uint256 indexed claimId, address indexed to, uint256 amount, uint256 remaining, bool credited);
    event AlarmRaised(
        address indexed watcher, uint64 seq, uint64 batchIndex, uint8 reason, uint64 frozenUntil, uint64 freezeCount
    );
    event Resumed(uint64 freezeCount);
    event ClaimVetoed(uint256 indexed claimId, uint256 dropped);
    event ClaimVoided(uint256 indexed claimId, uint256 dropped);
    event OwedWithdrawn(address indexed account, uint256 amount);

    error BadConfig();
    error Reentrancy();
    error PayoutsFrozen(uint64 until);
    error NotFrozen();
    error NotWatcher(address account);
    error BadReason();
    error BadSequence(uint64 expected);
    error BadQuorum();
    error NoSuchClaim(uint256 id);
    error NothingToClaim();
    error TransferFailed();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(
        string memory chainId,
        address[] memory watcherList,
        uint8 quorum,
        uint64 freezeFor,
        uint16 burst,
        uint16 refillPerHour,
        uint256 floor
    ) PQKeys(chainId) {
        if (watcherList.length == 0 || watcherList.length > 16) revert BadConfig();
        if (quorum == 0 || quorum > watcherList.length || freezeFor == 0) revert BadConfig();
        if (burst == 0 || burst > 10_000 || refillPerHour == 0 || refillPerHour > 10_000) revert BadConfig();
        if (floor == 0) revert BadConfig();
        resumeQuorum = quorum;
        freezeDuration = freezeFor;
        burstBps = burst;
        refillBpsPerHour = refillPerHour;
        budgetFloor = floor;
        for (uint256 i; i < watcherList.length; ++i) {
            address w = watcherList[i];
            if (w == address(0) || isWatcher[w]) revert BadConfig();
            isWatcher[w] = true;
            watchers.push(w);
            _bindIfNeeded(w);
        }
        lastRefill = uint64(block.timestamp);
    }

    /// @notice Pay queued claims in order from the budget. Anyone may call it.
    function processQueue(uint256 maxSteps) external nonReentrant returns (uint256 paidTotal) {
        if (block.timestamp < frozenUntil) revert PayoutsFrozen(frozenUntil);
        _refill();
        uint256 head = queueHead;
        uint256 n = claims.length;
        for (uint256 s; s < maxSteps && head < n; ++s) {
            Claim storage cl = claims[head];
            if (!cl.vetoed && _isVoid(head)) _voidClaim(head);
            if (cl.vetoed) {
                queueHead = ++head;
                continue;
            }
            uint256 pay = cl.amount - cl.paid;
            if (pay > tokens) pay = tokens;
            if (pay > escrow) pay = escrow;
            if (pay == 0) break;
            cl.paid += pay;
            tokens -= pay;
            escrow -= pay;
            paidTotal += pay;
            uint256 claimId = head;
            if (cl.paid == cl.amount) queueHead = ++head;
            // A recipient that refuses payment is credited instead, so it cannot block the queue.
            (bool ok,) = cl.to.call{value: pay, gas: 30_000}("");
            if (!ok) owed[cl.to] += pay;
            emit ExitPaid(claimId, cl.to, pay, cl.amount - cl.paid, !ok);
        }
    }

    function withdrawOwed() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingToClaim();
        owed[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit OwedWithdrawn(msg.sender, amount);
    }

    /// @notice A watcher's signed alarm freezes payouts. Anyone may relay it.
    function raiseAlarm(
        address watcher,
        uint64 subject,
        uint8 reason,
        uint64 seq,
        bytes calldata pubkey,
        bytes calldata signature
    ) external {
        if (!isWatcher[watcher]) revert NotWatcher(watcher);
        if (reason < REASON_INVARIANT || reason > REASON_MANUAL) revert BadReason();
        if (seq != alarmSeq[watcher]) revert BadSequence(alarmSeq[watcher]);
        _requireSigned(watcher, pubkey, signature, Texts.alarm(address(this), watcher, subject, reason, seq));

        alarmSeq[watcher] = seq + 1;
        uint64 count = _freeze();
        _onAlarm(subject, reason);
        emit AlarmRaised(watcher, seq, subject, reason, frozenUntil, count);
    }

    /// @dev Freezes payouts for freezeDuration from now, or keeps a longer freeze, and counts it.
    function _freeze() internal returns (uint64 count) {
        count = freezeCount + 1;
        freezeCount = count;
        uint64 until = uint64(block.timestamp) + freezeDuration;
        if (until > frozenUntil) frozenUntil = until;
    }

    /// @notice A quorum of watchers ends the current freeze. Signatures name the freeze count,
    /// so they cannot lift a later freeze.
    function resume(address[] calldata signers, bytes[] calldata pubkeys, bytes[] calldata signatures) external {
        if (block.timestamp >= frozenUntil) revert NotFrozen();
        uint64 count = freezeCount;
        _requireQuorum(signers, pubkeys, signatures, true, count);
        frozenUntil = uint64(block.timestamp);
        emit Resumed(count);
    }

    /// @notice While frozen, a quorum of watchers can drop one queued claim.
    function veto(
        uint256 claimId,
        address[] calldata signers,
        bytes[] calldata pubkeys,
        bytes[] calldata signatures
    ) external {
        if (block.timestamp >= frozenUntil) revert NotFrozen();
        if (claimId >= claims.length || claimId < queueHead || claims[claimId].vetoed) revert NoSuchClaim(claimId);
        _requireQuorum(signers, pubkeys, signatures, false, claimId);
        Claim storage cl = claims[claimId];
        cl.vetoed = true;
        emit ClaimVetoed(claimId, cl.amount - cl.paid);
    }

    function claimCount() external view returns (uint256) {
        return claims.length;
    }

    function watcherCount() external view returns (uint256) {
        return watchers.length;
    }

    function budgetNow() external view returns (uint256 available, uint256 capacity, uint256 refillPerHour) {
        uint256 e = _budgetBase();
        capacity = (e * burstBps) / 10_000;
        refillPerHour = (e * refillBpsPerHour) / 10_000;
        uint256 t = tokens + (e * refillBpsPerHour * (block.timestamp - lastRefill)) / 36_000_000;
        available = t > capacity ? capacity : t;
    }

    function _addToEscrow(uint256 amount) internal {
        escrow += amount;
    }

    function _queuePayout(address to, uint256 amount) internal returns (uint256 claimId) {
        claimId = claims.length;
        claims.push(Claim({to: to, vetoed: false, amount: amount, paid: 0}));
        emit PayoutQueued(claimId, to, amount);
    }

    /// @dev Stops paying a claim; its unpaid part stays in the escrow. A vetoed claim is left as it is.
    function _voidClaim(uint256 claimId) internal {
        Claim storage cl = claims[claimId];
        if (cl.vetoed) return;
        cl.vetoed = true;
        emit ClaimVoided(claimId, cl.amount - cl.paid);
    }

    /// @dev Whether the queue should void a claim when it reaches it, as one whose cause was undone.
    function _isVoid(uint256 claimId) internal view virtual returns (bool) {}

    /// @dev Called inside raiseAlarm, after the freeze and before its event.
    function _onAlarm(uint64 subject, uint8 reason) internal virtual {}

    function _requireQuorum(
        address[] calldata signers,
        bytes[] calldata pubkeys,
        bytes[] calldata signatures,
        bool isResume,
        uint256 subject
    ) internal view {
        uint256 n = signers.length;
        if (n < resumeQuorum || pubkeys.length != n || signatures.length != n) revert BadQuorum();
        address prev;
        for (uint256 i; i < n; ++i) {
            address w = signers[i];
            // Ascending order makes the signers distinct.
            if (w <= prev || !isWatcher[w]) revert BadQuorum();
            prev = w;
            bytes memory text = isResume
                // forge-lint: disable-next-line(unsafe-typecast)
                ? Texts.resume(address(this), w, uint64(subject)) // subject is freezeCount, a uint64
                : Texts.veto(address(this), w, subject);
            _requireSigned(w, pubkeys[i], signatures[i], text);
        }
    }

    function _budgetBase() internal view returns (uint256) {
        return escrow > budgetFloor ? escrow : budgetFloor;
    }

    function _refill() internal {
        uint256 e = _budgetBase();
        uint256 cap = (e * burstBps) / 10_000;
        uint256 t = tokens + (e * refillBpsPerHour * (block.timestamp - lastRefill)) / 36_000_000;
        tokens = t > cap ? cap : t;
        lastRefill = uint64(block.timestamp);
    }
}
