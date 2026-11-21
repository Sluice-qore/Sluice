// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExitGovernor} from "../src/ExitGovernor.sol";
import {PromiseCourt} from "../src/PromiseCourt.sol";
import {Fraud, Opening, TxBody} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {Texts} from "../src/lib/Texts.sol";
import {Harness} from "./utils/Harness.sol";

/// Private deposits (SPEC.md section 7) and promises (section 14).
contract DepositsAndPromisesTest is Harness {
    PromiseCourt court;

    function setUp() public override {
        super.setUp();
        court = PromiseCourt(gov.promiseCourt());
    }

    function expectRejected(Built memory b, Step memory s, uint256 i, uint8 reason) internal {
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(b.header.index, challenger, reason, 10 ether);
        challenge(b.header.index, b, s, i);
    }

    // Deposits

    function test_deposit_creditsTheRecipientItsCommitmentNames() public {
        uint64 k = depositFor(alice, carol, 2 ether);
        Step memory d = stepInbox(k);
        assertEq(acct[carol].balance, 2 ether);
        assertEq(acct[alice].balance, 0);
        assertEq(d.blind, blindFor(carol));
        Built memory b = build(one(d));
        submit(b);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        challenge(0, b, d, 0);
    }

    function test_fraud_aCreditTheCommitmentDoesNotOpen() public {
        uint64 k = depositFor(alice, carol, 2 ether);
        // The sequencer credits bob, naming him in the transition, without an opening for him.
        openings[k].recipient = bob;
        Step memory d = stepInbox(k);
        Built memory b = build(one(d));
        submit(b);
        expectRejected(b, d, 0, Fraud.INVALID_TX);
    }

    function test_fraud_aDepositCreditedToAnotherAccountThanItsHashNames() public {
        uint64 k = depositFor(alice, carol, 2 ether);
        Step memory d = stepInbox(k);
        acct[carol].balance -= 2 ether;
        _touch(bob);
        acct[bob].balance += 2 ether;
        d.post = current();
        Built memory b = build(one(d));
        submit(b);
        expectRejected(b, d, 0, Fraud.WRONG_POST_STATE);
    }

    function test_deposit_aVoidDepositIsRefundedToTheDepositor() public {
        uint64 k = depositFor(alice, carol, 2 ether);
        Step memory v = stepVoid(k);
        Built memory b = build(one(v));
        submit(b);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        challenge(0, b, v, 0);

        attestAs(w1, 0);
        vm.warp(block.timestamp + 3600);
        gov.claimPayout(0, opening(b, v, 0));
        uint256 before = alice.balance;
        vm.warp(block.timestamp + 3600);
        gov.processQueue(10);
        assertEq(alice.balance - before, 0.2 ether); // 2% of the 10 QOR floor
    }

    function test_fraud_aVoidDepositWhoseRefundGoesElsewhere() public {
        uint64 k = depositFor(alice, carol, 2 ether);
        Step memory v = stepVoid(k);
        v.payTo = seq;
        Built memory b = build(one(v));
        submit(b);
        expectRejected(b, v, 0, Fraud.WRONG_PAYOUT);
    }

    // Promises

    function promiseSig(bytes32 txHash, address to, uint256 amount, uint64 batchIndex, uint64 by)
        internal
        view
        returns (bytes memory)
    {
        return sign(seq, Texts.promiseText(address(gov), seq, txHash, to, amount, batchIndex, by));
    }

    function claim(bytes32 txHash, address to, uint256 amount, uint64 batchIndex, uint64 by)
        internal
        returns (bytes32)
    {
        return court.claimPromise(seq, txHash, to, amount, batchIndex, by, pk(seq), promiseSig(txHash, to, amount, batchIndex, by));
    }

    function test_promise_aKeptPromiseIsAnswered() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        uint64 by = uint64(block.timestamp) + 60;
        Built memory b = build(one(t));
        submit(b);
        vm.warp(by + 1);
        bytes32 id = claim(t.txHash, bob, 1 ether, 2, by);
        court.answerPromise(id, 1, opening(b, t, 0));
        vm.warp(block.timestamp + ANSWER_WINDOW + 1);
        vm.expectRevert(PromiseCourt.NotOpen.selector);
        court.settlePromise(id);
        assertEq(gov.bondOf(seq), 10 ether);
    }

    function test_promise_aBrokenPromiseIsPaidFromTheBond() public {
        fundedAndFinal(5 ether, 1 ether);
        bytes32 txHash = keccak256("a transfer the sequencer never included");
        uint64 by = uint64(block.timestamp) + 60;
        vm.warp(by + 1);
        bytes32 id = claim(txHash, bob, 1 ether, 1, by);
        vm.expectRevert(PromiseCourt.NotOpen.selector);
        court.settlePromise(id);
        vm.warp(block.timestamp + ANSWER_WINDOW + 1);
        uint256 escrowBefore = gov.escrow();
        assertEq(court.settlePromise(id), 1 ether);
        assertEq(gov.bondOf(seq), 9 ether);
        assertEq(gov.escrow() - escrowBefore, 1 ether);
        vm.expectRevert(PromiseCourt.NotOpen.selector);
        court.settlePromise(id);
    }

    function test_promise_refusals() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        uint64 by = uint64(block.timestamp) + 60;
        bytes memory key = pk(seq);
        bytes memory sig = promiseSig(t.txHash, bob, 1 ether, 1, by);

        vm.expectRevert(abi.encodeWithSelector(PromiseCourt.TooEarly.selector, by));
        court.claimPromise(seq, t.txHash, bob, 1 ether, 1, by, key, sig);

        vm.warp(by + 1);
        vm.expectRevert(PromiseCourt.BadSignature.selector);
        court.claimPromise(seq, t.txHash, bob, 2 ether, 1, by, key, sig);
        bytes memory aliceKey = pk(alice);
        vm.expectRevert(PromiseCourt.WrongKey.selector);
        court.claimPromise(seq, t.txHash, bob, 1 ether, 1, by, aliceKey, sig);

        bytes32 id = court.claimPromise(seq, t.txHash, bob, 1 ether, 1, by, key, sig);
        vm.expectRevert(PromiseCourt.AlreadyClaimed.selector);
        court.claimPromise(seq, t.txHash, bob, 1 ether, 1, by, key, sig);

        // Included, but in a batch submitted after the promised time.
        Built memory b = build(one(t));
        submit(b);
        Opening memory o = opening(b, t, 0);
        vm.expectRevert(PromiseCourt.NotKept.selector);
        court.answerPromise(id, 1, o);

        vm.expectRevert(ExitGovernor.NotCourt.selector);
        gov.payPromise(seq, bob, 1 ether);
    }

    function test_promise_aBatchLaterThanPromisedDoesNotKeepIt() public {
        fundedAndFinal(5 ether, 1 ether);
        submit(build(one(stepTransfer(bob, carol, 0.1 ether))));
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(one(t));
        submit(b);
        uint64 by = uint64(block.timestamp);
        vm.warp(by + 1);
        bytes32 id = claim(t.txHash, bob, 1 ether, 1, by);
        Opening memory o = opening(b, t, 0);
        vm.expectRevert(PromiseCourt.NotKept.selector);
        court.answerPromise(id, 2, o);
    }
}
