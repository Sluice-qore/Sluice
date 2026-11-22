// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Hatch} from "../src/Hatch.sol";
import {Operators} from "../src/Operators.sol";
import {Governor} from "../src/governor/Governor.sol";
import {AccountProof, Fraud} from "../src/Types.sol";
import {Harness} from "./utils/Harness.sol";

/// Version 6 (SPEC.md sections 11, 13, 15 and 17): money leaves only from a batch a second bonded
/// operator vouched for, a convicted batch's harm is repaired, deposits stop where the bonds stop,
/// and the hatch lives in its own contract.
contract AfterTheLieTest is Harness {
    // No vouch, no payout

    function test_claim_needsAVouch() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        Built memory b = build(one(e));
        submit(b);
        vm.warp(block.timestamp + 86400);
        assertTrue(gov.isFinal(1), "final after the long window");
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotVouched.selector, 1));
        gov.claimPayout(1, opening(b, e, 0));

        attestAs(w1, 1);
        gov.claimPayout(1, opening(b, e, 0));
        drain();
        assertEq(dave.balance, 1 ether);
    }

    // A convicted payout is repaired

    /// Nobody watched, so the lie went final; but nobody vouched, so it could never be claimed. The
    /// conviction pays the payee the exit named.
    function test_payoutLie_unvouchedIsNeverPaidAndTheRightPayeeIs() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        vm.warp(block.timestamp + 86400);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotVouched.selector, 1));
        gov.claimPayout(1, opening(b, e, 0));
        uint256 seqBefore = seq.balance;

        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchConvicted(1, challenger, Fraud.WRONG_PAYOUT, BOND);
        vm.expectEmit(address(gov));
        emit ExitGovernor.PayoutCorrected(0, 1, 0);
        challenge(1, b, e, 0);
        assertEq(gov.batchCount(), 2, "the batch's state is honest, so it stays");
        assertEq(gov.payoutClaim((uint256(1) << 32) | 0), type(uint256).max);

        attestAs(w1, 1);
        vm.expectRevert(ExitGovernor.AlreadyClaimed.selector);
        gov.claimPayout(1, opening(b, e, 0));
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.AlreadyConvicted.selector, 1));
        challenge(1, b, e, 0);

        vm.warp(gov.frozenUntil());
        drain();
        assertEq(dave.balance, 1 ether);
        assertEq(seq.balance, seqBefore);
        assertEq(gov.reserve(), BOND / 2, "the repair cost the reserve nothing");
    }

    /// A second operator vouched for the lie, so its claim was paid. The conviction pays the right
    /// payee again, from the reserve that half of both slashed bonds went into.
    function test_payoutLie_paidByAColludingVoucherIsRepaidFromTheReserve() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        gov.claimPayout(1, opening(b, e, 0));
        drain();
        uint256 escrowBefore = gov.escrow();

        vm.expectEmit(address(gov));
        emit Governor.ClaimVoided(0, 0);
        challenge(1, b, e, 0);
        assertEq(gov.reserve(), BOND - 1 ether, "half of both bonds, less what the lie took");
        assertEq(gov.escrow(), escrowBefore + 1 ether);

        vm.warp(gov.frozenUntil());
        drain();
        assertEq(dave.balance, 1 ether);
        assertEq(gov.escrow(), escrowBefore, "the escrow is whole again");
    }

    function test_payoutLie_aQueuedClaimIsVoidedBeforeItIsPaid() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        uint256 lie = gov.claimPayout(1, opening(b, e, 0));
        uint256 seqBefore = seq.balance;

        vm.expectEmit(address(gov));
        emit Governor.ClaimVoided(lie, 1 ether);
        challenge(1, b, e, 0);
        assertEq(gov.reserve(), BOND, "nothing was paid, so nothing is taken from the reserve");

        vm.warp(gov.frozenUntil());
        drain();
        assertEq(seq.balance, seqBefore);
        assertEq(dave.balance, 1 ether);
    }

    /// Each lying transition is convicted on its own; the bonds go at the first.
    function test_payoutLie_eachLyingTransitionIsRepaired() public {
        fundedAndFinal(5 ether, 2 ether);
        Step memory e1 = stepExit(alice, dave, 1 ether);
        Step memory e2 = stepExit(bob, carol, 0.5 ether);
        e1.payTo = seq;
        e2.payTo = seq;
        Built memory b = build(two(e1, e2));
        submit(b);
        vm.warp(block.timestamp + 86400);
        uint256 carolBefore = carol.balance;

        challenge(1, b, e1, 0);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchConvicted(1, challenger, Fraud.WRONG_PAYOUT, 0);
        challenge(1, b, e2, 1);

        vm.warp(gov.frozenUntil());
        drain();
        assertEq(dave.balance, 1 ether);
        assertEq(carol.balance - carolBefore, 0.5 ether);
    }

    // A convicted state closes the rollup at the batch before it

    /// Batch 1 credits carol's deposit, pays bob's exit and then lies about the state; a colluding
    /// voucher let bob's exit be claimed. The conviction drops batch 1, voids bob's claim, refunds
    /// carol's deposit, and everyone leaves with their balance in batch 0.
    function test_stateLie_everyoneLeavesWithTheirBalanceBeforeIt() public {
        fundedAndFinal(2 ether, 1 ether);
        AccountProof memory pa = proofOf(alice);
        AccountProof memory pb = proofOf(bob);
        uint64 k = depositAs(carol, 1 ether);
        Step memory d = stepInbox(k);
        Step memory e = stepExit(bob, dave, 0.4 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(three(d, e, t));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        uint256 bobsExit = gov.claimPayout(1, opening(b, e, 1));
        uint256[3] memory before = [alice.balance, bob.balance, carol.balance];

        challenge(1, b, t, 2);
        assertTrue(gov.hatchOpen());
        assertEq(hatch.inboxEnd(), k, "carol's deposit is refunded");
        assertEq(gov.frozenUntil(), 0, "closing needs no freeze");
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotFinal.selector, 1));
        gov.claimPayout(1, opening(b, e, 1));

        hatch.hatchExit(pa);
        hatch.hatchExit(pb);
        hatch.refundDeposit(k);
        vm.expectEmit(address(gov));
        emit Governor.ClaimVoided(bobsExit, 0.4 ether);
        drain();
        assertEq(alice.balance - before[0], 2 ether);
        assertEq(bob.balance - before[1], 1 ether);
        assertEq(carol.balance - before[2], 1 ether);
        assertEq(dave.balance, 0, "an exit from a dropped batch is not paid");
        assertEq(gov.escrow(), BOND, "what is left is the reserve, which belongs to nobody");
    }

    function test_stateLie_cannotBeConvictedOnceTheHatchIsOpen() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(one(t));
        submit(b);
        depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 86400);
        hatch.open();
        vm.expectRevert(ExitGovernor.HatchIsOpen.selector);
        challenge(1, b, t, 0);
    }

    /// With the operators gone, a final batch nobody vouched for can be claimed; a payout lie in it
    /// can still be convicted and repaired.
    function test_payoutLie_isRepairedAfterTheHatchOpens() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 86400);
        hatch.open();
        uint256 lie = gov.claimPayout(1, opening(b, e, 0));

        vm.expectEmit(address(gov));
        emit Governor.ClaimVoided(lie, 1 ether);
        challenge(1, b, e, 0);
        vm.warp(gov.frozenUntil());
        drain();
        assertEq(dave.balance, 1 ether);
    }

    // Deposits stop where the bonds stop

    function test_deposit_stopsWhereTheSecondLargestBondStops() public {
        ExitGovernor.Config memory c = config();
        c.bondBps = 2000;
        deploy(c);
        fundedAndFinal(2 ether, 1 ether);
        assertEq(ops.depositRoom(), 47 ether, "a 10 QOR bond covers 50 QOR of escrow");

        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.OverCapacity.selector, 47 ether));
        gov.deposit{value: 48 ether}(bytes32(uint256(1)), "");
        uint64 k = depositAs(carol, 47 ether);
        assertEq(ops.depositRoom(), 0);
        assertEq(ops.minBond(), BOND, "the sequencer can still take the deposit");
        submit(build(one(stepInbox(k))));

        ops.postBond{value: 5 ether}(w1);
        assertEq(ops.depositRoom(), 0, "one larger bond is not enough");
        ops.postBond{value: 5 ether}(w2);
        assertEq(ops.depositRoom(), 25 ether);
    }

    function test_deposit_waitsForTwoBondedOperators() public {
        ExitGovernor.Config memory c = config();
        c.hatch = hatchFor(HATCH_DELAY, adjudicator);
        ExitGovernor g = new ExitGovernor{value: BOND}(c);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.OverCapacity.selector, 0));
        g.deposit{value: 1 ether}(bytes32(uint256(1)), "");
        g.operators().postBond{value: BOND}(w1);
        assertEq(g.operators().depositRoom(), type(uint256).max, "bondBps 0 sets no limit");
    }

    /// Half a slash goes to the reserve, outside the escrow, so it lifts neither the minimum bond
    /// nor the exit budget.
    function test_slash_leavesTheMinimumBondAndTheBudgetAlone() public {
        ExitGovernor.Config memory c = config();
        c.bondBps = 2000;
        deploy(c);
        fundedAndFinal(20 ether, 5 ether);
        uint256 minBefore = ops.minBond();
        (, uint256 capacityBefore,) = gov.budgetNow();
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(one(t));
        submit(b);
        attestAs(w1, 1);
        challenge(1, b, t, 0);
        (, uint256 capacityAfter,) = gov.budgetNow();
        assertEq(gov.reserve(), BOND);
        assertEq(ops.minBond(), minBefore);
        assertEq(capacityAfter, capacityBefore);
    }

    // Each new boundary accepts only its one caller

    function test_boundary_onlyTheGovernorClosesTheHatchAtAConviction() public {
        vm.expectRevert(Hatch.NotGovernor.selector);
        hatch.closeAt();
    }

    function test_boundary_onlyTheHatchClosesTheRollupOrQueuesItsPayouts() public {
        vm.expectRevert(ExitGovernor.NotHatch.selector);
        gov.closeByHatch();
        vm.expectRevert(ExitGovernor.NotHatch.selector);
        gov.queueByHatch(alice, 1 ether, alice);
    }

    function test_boundary_theHatchRefusesBeforeItOpens() public {
        fundedAndFinal(2 ether, 1 ether);
        AccountProof memory p = proofOf(alice);
        vm.expectRevert(Hatch.HatchNotOpen.selector);
        hatch.hatchExit(p);
        vm.expectRevert(Hatch.HatchNotOpen.selector);
        hatch.refundDeposit(0);
    }

    function drain() internal {
        for (uint256 i; i < 400 && gov.queueHead() < gov.claimCount(); ++i) {
            vm.warp(block.timestamp + 10 minutes);
            gov.processQueue(16);
        }
        assertEq(gov.queueHead(), gov.claimCount());
    }
}
