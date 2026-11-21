// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Governor} from "../../src/governor/Governor.sol";
import {FakeMLDSA, MockPqcKeyStatus, MockPqcVerify} from "../mocks/MockPQC.sol";

/// The smallest Governor: anyone deposits, and the handler queues payouts.
contract BudgetHarness is Governor {
    constructor(address[] memory watcherList) Governor("qorechain-diana", watcherList, 2, 6 hours, 200, 2000, 10 ether) {}

    function deposit() external payable {
        _addToEscrow(msg.value);
    }

    function queue(address to, uint256 amount) external returns (uint256) {
        return _queuePayout(to, amount);
    }
}

contract Refuser {}

/// Drives the harness with random deposits, payouts, payments and time, and keeps what the
/// invariants compare against.
contract BudgetHandler is Test {
    BudgetHarness public gov;
    address[] public recipients;
    uint256 public deposited;
    uint256 public maxBase;
    uint256 public start;
    /// The largest amount by which payments in any window exceeded the budget's bound; 0 if never.
    uint256 public worstExcess;

    uint256[] internal times;
    uint256[] internal paidAt;

    constructor(BudgetHarness g) {
        gov = g;
        recipients.push(makeAddr("alice"));
        recipients.push(makeAddr("bob"));
        recipients.push(address(new Refuser()));
        start = block.timestamp;
        maxBase = g.budgetFloor();
        times.push(block.timestamp);
        paidAt.push(0);
    }

    function paid() public view returns (uint256) {
        return deposited - gov.escrow();
    }

    function deposit(uint256 amount) external {
        amount = bound(amount, 0.1 ether, 50 ether);
        vm.deal(address(this), amount);
        gov.deposit{value: amount}();
        deposited += amount;
        if (gov.escrow() > maxBase) maxBase = gov.escrow();
    }

    function queue(uint256 who, uint256 amount) external {
        gov.queue(recipients[who % recipients.length], bound(amount, 1, 20 ether));
    }

    function process(uint256 steps) external {
        gov.processQueue(bound(steps, 1, 16));
        uint256 now_ = block.timestamp;
        uint256 total = paid();
        uint256 cap = (maxBase * gov.burstBps()) / 10_000;
        uint256 rate = maxBase * gov.refillBpsPerHour();
        for (uint256 i; i < times.length; ++i) {
            uint256 allowed = cap + (rate * (now_ - times[i])) / 36_000_000;
            uint256 moved = total - paidAt[i];
            if (moved > allowed && moved - allowed > worstExcess) worstExcess = moved - allowed;
        }
        times.push(now_);
        paidAt.push(total);
    }

    function wait(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 hours));
    }
}

/// The budget's promises (docs/GOVERNOR.md): no more than the budget leaves in any window, claims
/// are paid in the order they were queued, and nothing is created or lost on the way.
contract BudgetInvariantTest is Test {
    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;

    BudgetHarness gov;
    BudgetHandler handler;

    function setUp() public {
        vm.etch(VERIFY, address(new MockPqcVerify()).code);
        vm.etch(KEY_STATUS, address(new MockPqcKeyStatus()).code);
        address w1 = makeAddr("watcher-1");
        address w2 = makeAddr("watcher-2");
        MockPqcKeyStatus(KEY_STATUS).set(w1, true, 1, FakeMLDSA.pubkeyFor(w1), true);
        MockPqcKeyStatus(KEY_STATUS).set(w2, true, 1, FakeMLDSA.pubkeyFor(w2), true);
        address[] memory watchers = new address[](2);
        (watchers[0], watchers[1]) = w1 < w2 ? (w1, w2) : (w2, w1);
        gov = new BudgetHarness(watchers);
        handler = new BudgetHandler(gov);
        targetContract(address(handler));
    }

    /// In any window, payments stay within one burst plus the refill over the window's length,
    /// taken at the largest escrow the budget ever saw.
    /// forge-config: default.invariant.depth = 120
    function invariant_paymentsStayWithinTheBudget() public view {
        assertEq(handler.worstExcess(), 0);
        uint256 rate = handler.maxBase() * gov.refillBpsPerHour();
        assertLe(handler.paid(), (rate * (block.timestamp - handler.start())) / 36_000_000, "the bucket starts empty");
    }

    /// forge-config: default.invariant.depth = 120
    function invariant_nothingIsCreatedOrLost() public view {
        Refuser refuser = Refuser(handler.recipients(2));
        assertEq(address(gov).balance, gov.escrow() + gov.owed(address(refuser)));
        assertEq(handler.deposited(), gov.escrow() + handler.paid());
    }

    /// Claims before the head are paid in full, the head may be paid in part, and nothing after it is paid.
    /// forge-config: default.invariant.depth = 120
    function invariant_claimsArePaidInOrder() public view {
        uint256 head = gov.queueHead();
        uint256 n = gov.claimCount();
        for (uint256 i; i < n; ++i) {
            (,, uint256 amount, uint256 paid) = gov.claims(i);
            assertLe(paid, amount);
            if (i < head) assertEq(paid, amount);
            if (i > head) assertEq(paid, 0);
        }
    }

    /// A recipient that refuses QOR is credited and the queue moves past it.
    /// forge-config: default.invariant.depth = 120
    function invariant_aRefusingRecipientNeverBlocksTheQueue() public view {
        uint256 head = gov.queueHead();
        if (head == 0) return;
        (address to,, uint256 amount, uint256 paid) = gov.claims(head - 1);
        assertEq(paid, amount);
        if (to == handler.recipients(2)) assertGt(gov.owed(to), 0);
    }
}
