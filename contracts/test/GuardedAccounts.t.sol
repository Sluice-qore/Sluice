// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Fraud, Policy, TxBody} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {Harness} from "./utils/Harness.sol";

/// Guarded accounts (SPEC.md section 6), blinded leaves (section 5) and the batch clock (section 9).
contract GuardedAccountsTest is Harness {
    function setUp() public override {
        super.setUp();
        gov.bindKey(carol);
    }

    /// Submit the steps, attest and wait an hour, so the next batch starts from a final state.
    function settled(Step[] memory steps) internal returns (Built memory b) {
        b = build(steps);
        submit(b);
        attestAs(w1, b.header.index);
        vm.warp(block.timestamp + 3600);
    }

    function policy(address owner, uint256 cap, address guardian) internal returns (Step memory) {
        return stepUser(Hashing.KIND_POLICY, owner, guardian, cap, 0);
    }

    function guard(uint8 kind, address guardian, address account) internal returns (Step memory) {
        return stepUser(kind, guardian, account, 0, 0);
    }

    function noFraud(Built memory b, Step[] memory steps) internal {
        for (uint256 i; i < steps.length; ++i) {
            vm.expectRevert(ExitGovernor.NoFraud.selector);
            challenge(b.header.index, b, steps[i], i);
        }
    }

    function expectRejected(Built memory b, Step memory s, uint256 i, uint8 reason) internal {
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(b.header.index, challenger, reason, 10 ether);
        challenge(b.header.index, b, s, i);
    }

    // The cap

    function test_cap_isImmediateAndHoldsAnHonestBatch() public {
        fundedAndFinal(5 ether, 1 ether);
        Step[] memory steps = three(
            policy(alice, 1 ether, address(0)),
            stepTransfer(alice, bob, 0.6 ether),
            stepUser(Hashing.KIND_TRANSFER, alice, carol, 0.4 ether, keccak256("invoice 7"))
        );
        Built memory b = build(steps);
        submit(b);
        assertEq(acct[alice].policy.cap, 1 ether);
        assertEq(acct[alice].policy.allowance, 0);
        noFraud(b, steps);
    }

    function test_cap_aBatchThatSpendsPastItIsRejected() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(two(policy(alice, 1 ether, address(0)), stepTransfer(alice, bob, 0.6 ether)));
        // 0.4 QOR left; an hour later the allowance is full again, so wait less.
        vm.warp(block.timestamp - 3600 + 600);
        Step memory t = stepTransferAnyway(alice, bob, 1 ether);
        Built memory b = build(one(t));
        submit(b);
        expectRejected(b, t, 0, Fraud.INVALID_TX);
    }

    function test_cap_refillsOverTheHour() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(two(policy(alice, 1 ether, address(0)), stepTransfer(alice, bob, 1 ether)));
        // An hour has passed since the spend: the allowance is full again.
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(one(t));
        submit(b);
        noFraud(b, one(t));
    }

    // The guardian

    function test_guardian_freezesAndASpendIsRejected() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(two(policy(alice, 0, carol), guard(Hashing.KIND_FREEZE, carol, alice)));
        assertTrue(acct[alice].policy.frozen);
        Step memory t = stepTransferAnyway(alice, bob, 0.5 ether);
        Built memory b = build(one(t));
        submit(b);
        expectRejected(b, t, 0, Fraud.INVALID_TX);
    }

    function test_guardian_createsItsOwnLeafWithABlind() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(one(policy(alice, 0, carol)));
        Step memory f = guard(Hashing.KIND_FREEZE, carol, alice);
        assertEq(f.blind, blindFor(carol));
        Step memory u = guard(Hashing.KIND_UNFREEZE, carol, alice);
        assertEq(u.blind, bytes32(0));
        Built memory b = build(two(f, u));
        submit(b);
        noFraud(b, two(f, u));
    }

    function test_guardian_aStrangerCannotFreeze() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(one(policy(alice, 0, carol)));
        // bob is not alice's guardian, but the sequencer applies his freeze anyway.
        uint64 nonce = acct[bob].nonce;
        bytes memory text = txText(Hashing.KIND_FREEZE, bob, alice, 0, nonce, 0);
        Step memory s;
        s.body = TxBody(Hashing.KIND_FREEZE, bob, alice, 0, nonce, 0, 0, sign(bob, text), 0);
        s.txHash = Hashing.userTxHash(text, s.body.signature);
        s.pre = current();
        s.first = proofOf(alice);
        acct[alice].policy.frozen = true;
        s.second = proofOf(bob);
        acct[bob].nonce += 1;
        s.post = current();
        Built memory b = build(one(s));
        submit(b);
        expectRejected(b, s, 0, Fraud.INVALID_TX);
    }

    function test_guardian_aForcedFreezeTheSequencerIgnores() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(one(policy(alice, 0, carol)));
        uint64 k = forceAs(Hashing.KIND_FREEZE, carol, alice, 0, 0, 0);
        // The challenger's proofs are those of the freeze applied; the batch claims nothing changed.
        Step memory f = stepInbox(k);
        f.post = f.pre;
        f.blind = 0;
        Built memory b = build(one(f));
        submit(b);
        // Applied, it would freeze alice and create carol's leaf; the batch claims nothing changed.
        expectRejected(b, f, 0, Fraud.WRONG_POST_STATE);
    }

    function test_guardian_aForcedFreezeTakesEffect() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(one(policy(alice, 0, carol)));
        uint64 k = forceAs(Hashing.KIND_FREEZE, carol, alice, 0, 0, 0);
        Step memory f = stepInbox(k);
        assertTrue(acct[alice].policy.frozen);
        Built memory b = build(one(f));
        submit(b);
        noFraud(b, one(f));
    }

    // Waiting changes

    function test_change_looseningWaitsAndTheGuardianCancels() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(one(policy(alice, 1 ether, carol)));
        Step memory raise = policy(alice, 5 ether, carol);
        Policy memory p = acct[alice].policy;
        assertEq(p.cap, 1 ether);
        assertTrue(p.pending);
        assertEq(p.pendingCap, 5 ether);
        assertEq(p.pendingAt, block.timestamp + POLICY_DELAY);
        Step memory cancel = guard(Hashing.KIND_CANCEL, carol, alice);
        assertFalse(acct[alice].policy.pending);
        Built memory b = build(two(raise, cancel));
        submit(b);
        noFraud(b, two(raise, cancel));

        attestAs(w1, b.header.index);
        vm.warp(block.timestamp + POLICY_DELAY);
        Step memory t = stepTransferAnyway(alice, bob, 2 ether);
        Built memory c = build(one(t));
        submit(c);
        expectRejected(c, t, 0, Fraud.INVALID_TX);
    }

    function test_change_theOwnerUnfreezesAfterTheDelay() public {
        fundedAndFinal(5 ether, 1 ether);
        settled(two(policy(alice, 0, carol), guard(Hashing.KIND_FREEZE, carol, alice)));
        // While frozen, every change by the owner waits, and taking effect unfreezes the account.
        Step memory ask = policy(alice, 0, address(0));
        assertTrue(acct[alice].policy.pending);
        settled(one(ask));
        vm.warp(block.timestamp + POLICY_DELAY);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Policy memory p = acct[alice].policy;
        assertFalse(p.frozen);
        assertEq(p.guardian, address(0));
        assertEq(Hashing.policyHash(p), bytes32(0));
        Built memory b = build(one(t));
        submit(b);
        noFraud(b, one(t));
    }

    // Blinds

    function test_blind_aCreatedLeafNeedsOne() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory t = stepTransfer(alice, carol, 1 ether);
        acct[carol].blind = 0;
        t.blind = 0;
        t.post = current();
        Built memory b = build(one(t));
        submit(b);
        expectRejected(b, t, 0, Fraud.WRONG_POST_STATE);
    }

    function test_blind_onlyACreatedLeafHasOne() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.blind = keccak256("stray");
        Built memory b = build(one(t));
        submit(b);
        expectRejected(b, t, 0, Fraud.WRONG_POST_STATE);
    }

    function test_blind_hidesTheBalanceInTheLeaf() public {
        fundedAndFinal(5 ether, 1 ether);
        bytes32 guess = Hashing.accountLeaf(alice, 5 ether, 0, 0, 0);
        assertTrue(leafOfAccount(alice) != guess);
        assertEq(leafOfAccount(alice), Hashing.accountLeaf(alice, 5 ether, 0, blindFor(alice), 0));
    }

    // The batch clock

    function test_time_neverRunsBackwards() public {
        fundedAndFinal(5 ether, 1 ether);
        Built memory b = build(one(stepTransfer(alice, bob, 1 ether)));
        b.header.time = gov.getBatch(gov.batchCount() - 1).time - 1;
        b.signature = signHeader(b.header);
        vm.expectRevert(ExitGovernor.BadHeader.selector);
        submit(b);
    }
}
