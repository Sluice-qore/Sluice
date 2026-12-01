// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Hatch} from "../src/Hatch.sol";
import {Operators} from "../src/Operators.sol";
import {Governor} from "../src/governor/Governor.sol";
import {AccountProof, Fraud} from "../src/Types.sol";
import {Harness} from "./utils/Harness.sol";

/// Version 7 (SPEC.md sections 11, 15 and 17): only a batch a second bonded operator vouched for is
/// ever settled, the hatch state is always such a batch, a vouch holds its bond for a day, and a
/// state lie can be convicted after the hatch is open.
contract VouchedTest is Harness {
    /// The sequencer signs a batch, alone, that hands itself 3 QOR nobody deposited.
    function lieCreditingTheSequencer() internal returns (Built memory b, Step memory t) {
        t = stepTransfer(alice, bob, 1 ether);
        _touch(seq);
        acct[seq].balance += 3 ether;
        t.post = current();
        b = build(one(t));
        submit(b);
    }

    function decoyOnTop() internal returns (Built memory b, Step memory d) {
        d = stepTransfer(alice, bob, 0.5 ether);
        d.post.accountsRoot = keccak256("decoy");
        b = build(one(d));
        submit(b);
    }

    // The hatch state is always vouched

    /// Every watcher is away for a day, so the lie goes final; then the sequencer stops. The hatch
    /// opens at the batch before the lie, and the liar has nothing to exit with.
    function test_hatch_opensAtTheNewestVouchedBatch() public {
        fundedAndFinal(5 ether, 1 ether);
        AccountProof memory pa = proofOf(alice);
        AccountProof memory pb = proofOf(bob);
        bytes32 vouchedRoot = gov.getBatch(0).accountsRoot;
        lieCreditingTheSequencer();
        AccountProof memory ps = proofOf(seq);
        uint64 k = depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 86400);
        uint256[3] memory before = [alice.balance, bob.balance, carol.balance];

        hatch.open();
        assertEq(gov.batchCount(), 1, "the lie nobody vouched for is dropped");
        assertEq(hatch.batches(), 1);
        assertEq(hatch.root(), vouchedRoot);
        assertEq(hatch.inboxEnd(), 2);
        vm.expectRevert(Hatch.ProofMismatch.selector);
        hatch.hatchExit(ps);

        hatch.hatchExit(pa);
        hatch.hatchExit(pb);
        hatch.refundDeposit(k);
        drain();
        assertEq(alice.balance - before[0], 5 ether);
        assertEq(bob.balance - before[1], 1 ether);
        assertEq(carol.balance - before[2], 1 ether);
        assertEq(gov.escrow(), 0);
    }

    /// Dropping honest batches nobody vouched for at the hatch costs their signer nothing.
    function test_hatch_dropsUnvouchedBatchesUnpunished() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 1 ether))));
        forceExitAs(alice, dave, 0.5 ether, 1);
        vm.warp(block.timestamp + 7200);
        hatch.open();
        assertEq(gov.batchCount(), 1);
        assertEq(ops.hatchPool(), BOND, "the sequencer's whole bond pays for the exits");
        assertEq(gov.reserve(), 0);
    }

    function test_unvouched_aStateLieIsRejectedHoweverOld() public {
        fundedAndFinal(5 ether, 1 ether);
        (Built memory b, Step memory t) = lieCreditingTheSequencer();
        vm.warp(block.timestamp + 86400);
        assertTrue(gov.isFinal(1));
        challenge(1, b, t, 0);
        assertEq(gov.batchCount(), 1);
        assertFalse(gov.hatchOpen(), "a lie nothing was paid from does not close the rollup");
        assertEq(gov.reserve(), BOND / 2);
    }

    /// The liar convicts a decoy after an earlier lie. Neither was vouched for, so each is rejected
    /// on its own and the rollup stays open.
    function test_unvouched_aDecoyCannotLockInAnEarlierLie() public {
        fundedAndFinal(5 ether, 1 ether);
        (Built memory b, Step memory t) = lieCreditingTheSequencer();
        (Built memory db, Step memory d) = decoyOnTop();
        vm.warp(block.timestamp + 86400);

        challenge(2, db, d, 0);
        assertFalse(gov.hatchOpen());
        assertEq(gov.batchCount(), 2);
        challenge(1, b, t, 0);
        assertEq(gov.batchCount(), 1);
    }

    // A state lie is convicted after the hatch is open

    /// The sequencer and a watcher collude: both vouched for the lie and for a decoy on top of it.
    /// They convict the decoy, the rollup closes at the lie, and the liar takes its hatch exit. The
    /// lie is then convicted: the hatch moves back, the liar's exit is voided, and alice, who had
    /// exited at the lie, exits again from the state before it.
    function test_stateLie_convictedAfterTheHatchOpensMovesTheHatchBack() public {
        fundedAndFinal(5 ether, 1 ether);
        AccountProof memory pa = proofOf(alice);
        AccountProof memory pb = proofOf(bob);
        (Built memory b, Step memory t) = lieCreditingTheSequencer();
        AccountProof memory ps = proofOf(seq);
        AccountProof memory paLie = proofOf(alice);
        attestAs(w1, 1);
        (Built memory db, Step memory d) = decoyOnTop();
        attestAs(w1, 2);
        vm.warp(block.timestamp + 3600);

        challenge(2, db, d, 0);
        assertEq(hatch.batches(), 2, "the hatch opens at the lie");
        uint256 liarsExit = hatch.hatchExit(ps);
        uint256 alicesFirst = hatch.hatchExit(paLie);
        uint256[2] memory before = [alice.balance, bob.balance];
        uint256 seqBefore = seq.balance;

        vm.expectEmit(address(hatch));
        emit Hatch.HatchOpened(1, 2, gov.getBatch(0).accountsRoot);
        challenge(1, b, t, 0);
        assertEq(gov.batchCount(), 1);
        assertEq(gov.voidFrom(), 1);

        hatch.hatchExit(pa);
        hatch.hatchExit(pb);
        vm.expectRevert(Hatch.NothingToClaim.selector);
        hatch.hatchExit(pa);
        vm.expectEmit(address(gov));
        emit Governor.ClaimVoided(liarsExit, 3 ether);
        vm.expectEmit(address(gov));
        emit Governor.ClaimVoided(alicesFirst, 4 ether);
        drain();
        assertEq(alice.balance - before[0], 5 ether);
        assertEq(bob.balance - before[1], 1 ether);
        assertEq(seq.balance, seqBefore);
    }

    /// A refund stays good when the hatch moves back: the deposit stays unconsumed.
    function test_stateLie_aRefundSurvivesTheHatchMovingBack() public {
        fundedAndFinal(5 ether, 1 ether);
        (Built memory b, Step memory t) = lieCreditingTheSequencer();
        attestAs(w1, 1);
        (Built memory db, Step memory d) = decoyOnTop();
        attestAs(w1, 2);
        uint64 k = depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 3600);
        challenge(2, db, d, 0);
        hatch.refundDeposit(k);
        challenge(1, b, t, 0);
        vm.expectRevert(Hatch.NothingToClaim.selector);
        hatch.refundDeposit(k);
        uint256 carolBefore = carol.balance;
        drain();
        assertEq(carol.balance - carolBefore, 1 ether);
    }

    // A vouch holds its bond for a day

    /// The vouched batch is final in an hour; the voucher cannot leave before the lie is convicted
    /// an hour later, so its bond answers for the lie.
    function test_vouch_holdsTheBondUntilTheLieIsConvicted() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 7200);
        assertTrue(gov.isFinal(1));
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(w1);

        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchConvicted(1, challenger, Fraud.WRONG_PAYOUT, 2 * BOND);
        challenge(1, b, e, 0);
    }

    function drain() internal {
        for (uint256 i; i < 400 && gov.queueHead() < gov.claimCount(); ++i) {
            vm.warp(block.timestamp + 10 minutes);
            gov.processQueue(16);
        }
        assertEq(gov.queueHead(), gov.claimCount());
    }
}
