// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Adjudicator} from "../src/Adjudicator.sol";
import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Hatch} from "../src/Hatch.sol";
import {Operators} from "../src/Operators.sol";
import {Governor} from "../src/governor/Governor.sol";
import {PQKeys} from "../src/governor/PQKeys.sol";
import {AccountProof, Batch, BatchHeader, Fraud, Opening, PlainTransition, StateOpening, TxBody} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {PQC} from "../src/lib/PQC.sol";
import {Texts} from "../src/lib/Texts.sol";
import {Harness} from "./utils/Harness.sol";

/// A payout recipient that refuses QOR until told otherwise.
contract Refuser {
    ExitGovernor public gov;
    bool public accept;

    constructor(ExitGovernor g) {
        gov = g;
    }

    function setAccept(bool a) external {
        accept = a;
    }

    function pull() external {
        gov.withdrawOwed();
    }

    receive() external payable {
        require(accept, "refused");
    }
}

contract ExitGovernorTest is Harness {
    // Setup and keys

    function test_constructor_bindsSequencerWatchersAndAuditor() public view {
        assertEq(gov.keyHash(seq), keccak256(pk(seq)));
        assertEq(gov.keyHash(w1), keccak256(pk(w1)));
        assertEq(gov.keyHash(w2), keccak256(pk(w2)));
        assertEq(gov.keyHash(auditor), keccak256(pk(auditor)));
        assertEq(ops.bondOf(seq), 10 ether);
        assertEq(gov.headState(), Hashing.GENESIS);
    }

    function test_constructor_refusesInconsistentParameters() public {
        ExitGovernor.Config memory c = config();
        c.slowPeriod = c.challengePeriod - 1;
        c.hatch = hatchFor(HATCH_DELAY, adjudicator);
        vm.expectRevert(Governor.BadConfig.selector);
        new ExitGovernor(c);

        c = config();
        c.hatch = hatchFor(c.inclusionDelay, adjudicator);
        vm.expectRevert(Governor.BadConfig.selector);
        new ExitGovernor(c);

        c = config();
        c.minExit = 0;
        c.hatch = hatchFor(HATCH_DELAY, adjudicator);
        vm.expectRevert(Governor.BadConfig.selector);
        new ExitGovernor(c);

        c = config();
        c.chainId = "qorechain diana";
        c.hatch = hatchFor(HATCH_DELAY, adjudicator);
        vm.expectRevert(PQKeys.BadChainId.selector);
        new ExitGovernor(c);
    }

    /// The hatch is deployed first, so the governor checks that it names this governor and its
    /// adjudicator: a hatch bound to anything else could never be rebound.
    function test_constructor_refusesAHatchForAnotherGovernor() public {
        ExitGovernor.Config memory c = config();
        c.hatch = new Hatch(address(gov), HATCH_DELAY, adjudicator);
        vm.expectRevert(Governor.BadConfig.selector);
        new ExitGovernor(c);

        c.hatch = hatchFor(HATCH_DELAY, new Adjudicator());
        vm.expectRevert(Governor.BadConfig.selector);
        new ExitGovernor(c);

        c.hatch = hatchFor(HATCH_DELAY, adjudicator);
        ExitGovernor g = new ExitGovernor(c);
        assertEq(address(g.hatch()), address(c.hatch));
    }

    function test_bindKey_anyoneMayBindARegisteredKey() public {
        gov.bindKey(carol);
        assertEq(gov.keyHash(carol), keccak256(pk(carol)));
    }

    function test_bindKey_refusesAnUnregisteredKey() public {
        vm.expectRevert(abi.encodeWithSelector(PQC.KeyNotUsable.selector, dave));
        gov.bindKey(dave);
    }

    // The inbox

    function test_deposit_queuesOnlyACommitment() public {
        uint64 k = depositFor(alice, bob, 2 ether);
        (address account, uint8 kind, uint8 inner, uint64 time, address to, uint64 nonce, uint256 amount, bytes32 data) =
            gov.inbox(k);
        assertEq(account, alice);
        assertEq(kind, Hashing.KIND_DEPOSIT);
        assertEq(inner, 0);
        assertEq(time, block.timestamp);
        assertEq(to, address(0));
        assertEq(nonce, 0);
        assertEq(amount, 2 ether);
        assertEq(data, Hashing.commitment(bob, openings[k].salt));
        assertEq(gov.escrow(), 2 ether);
        // A deposit binds nobody: that would name its recipient.
        assertEq(gov.keyHash(alice), bytes32(0));
        assertEq(gov.keyHash(bob), bytes32(0));
    }

    function test_deposit_refusesSmallAmountsAndFractions() public {
        vm.prank(alice);
        vm.expectRevert(ExitGovernor.BadAmount.selector);
        gov.deposit{value: 0.5 ether}(bytes32(uint256(1)), "");

        vm.prank(alice);
        vm.expectRevert(ExitGovernor.BadAmount.selector);
        gov.deposit{value: 1 ether + 1}(bytes32(uint256(1)), "");
    }

    function test_forceTx_queuesTheSignedTransaction() public {
        uint64 k = forceAs(Hashing.KIND_TRANSFER, alice, bob, 1 ether, 0, keccak256("invoice 7"));
        (address account, uint8 kind, uint8 inner,, address to, uint64 nonce, uint256 amount, bytes32 data) = gov.inbox(k);
        assertEq(account, alice);
        assertEq(kind, Hashing.KIND_FORCED);
        assertEq(inner, Hashing.KIND_TRANSFER);
        assertEq(to, bob);
        assertEq(nonce, 0);
        assertEq(amount, 1 ether);
        assertEq(data, keccak256("invoice 7"));
        assertEq(gov.escrow(), 0);
        assertEq(gov.keyHash(alice), keccak256(pk(alice)));
    }

    function test_forceTx_refusesBadSignaturesKeysAndKinds() public {
        bytes memory key = pk(alice);
        bytes memory bobKey = pk(bob);
        bytes memory sig = sign(alice, exitText(alice, dave, 1 ether, 0));

        vm.expectRevert(PQKeys.BadSignature.selector);
        gov.forceTx(Hashing.KIND_EXIT, alice, dave, 2 ether, 0, 0, key, sig);

        vm.expectRevert(PQKeys.BadSignature.selector);
        gov.forceTx(Hashing.KIND_TRANSFER, alice, dave, 1 ether, 0, 0, key, sig);

        vm.expectRevert(abi.encodeWithSelector(PQKeys.WrongKey.selector, alice));
        gov.forceTx(Hashing.KIND_EXIT, alice, dave, 1 ether, 0, 0, bobKey, sig);

        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.BadKind.selector, Hashing.KIND_DEPOSIT));
        gov.forceTx(Hashing.KIND_DEPOSIT, alice, dave, 1 ether, 0, 0, key, sig);

        vm.expectRevert(abi.encodeWithSelector(PQC.KeyNotUsable.selector, dave));
        gov.forceTx(Hashing.KIND_EXIT, dave, alice, 1 ether, 0, 0, key, sig);
    }

    // Batches

    function test_submit_acceptsABatchWhoseBooksBalance() public {
        uint64 k = depositAs(alice, 2 ether);
        submit(build(one(stepInbox(k))));
        assertEq(gov.batchCount(), 1);
        assertEq(gov.headState(), digest(current()));
        assertEq(gov.headInboxEnd(), 1);
        Batch memory head = gov.getBatch(0);
        (uint256 s, uint256 e) = (head.supply, head.exited);
        assertEq(s, 2 ether);
        assertEq(e, 0);
    }

    function test_submit_refusesAnotherKeysSignature() public {
        uint64 k = depositAs(alice, 2 ether);
        Built memory b = build(one(stepInbox(k)));
        b.signature = sign(bob, Texts.batch(address(gov), b.header));
        vm.expectRevert(PQKeys.BadSignature.selector);
        submit(b);
    }

    function test_submit_refusesHeadersThatDoNotFitTheChain() public {
        uint64 k = depositAs(alice, 2 ether);
        Built memory b = build(one(stepInbox(k)));
        BatchHeader memory good = b.header;

        BatchHeader[] memory bad = new BatchHeader[](7);
        for (uint256 i; i < bad.length; ++i) {
            bad[i] = BatchHeader(
                good.index,
                good.prevState,
                good.accountsRoot,
                good.supply,
                good.exited,
                good.transitionsRoot,
                good.txCount,
                good.inboxStart,
                good.inboxEnd,
                good.time,
                good.dataHash,
                good.plaintextHash
            );
        }
        bad[0].index = 1;
        bad[1].prevState = keccak256("elsewhere");
        bad[2].txCount = 0;
        bad[3].txCount = MAX_TXS + 1;
        bad[4].inboxEnd = 2;
        bad[5].dataHash = keccak256("other bytes");
        bad[6].time = uint64(block.timestamp) + 1;
        bytes memory key = pk(seq);
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(ExitGovernor.BadHeader.selector);
            gov.submitBatch(bad[i], key, b.signature, b.sealedPayload);
        }
    }

    function test_submit_refusesBooksThatDoNotBalance() public {
        uint64 k = depositAs(alice, 2 ether);
        Step[] memory steps = one(stepInbox(k));
        steps[0].post.supply = 3 ether;
        Built memory b = build(steps);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.Unbalanced.selector, 2 ether, 3 ether, 0));
        submit(b);
    }

    function test_submit_refusesAnExitedTotalThatGoesDown() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepExit(alice, dave, 1 ether))));
        Step memory t = stepTransfer(bob, alice, 0.5 ether);
        t.post.supply += 1 ether;
        t.post.exited -= 1 ether;
        Built memory b = build(one(t));
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.Unbalanced.selector, 3 ether, 3 ether, 0));
        submit(b);
    }

    function test_submit_refusesBondBelowMinimum() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(one(t));
        submit(b);
        challenge(1, b, t, 0);
        Built memory again = build(one(stepTransfer(bob, carol, 0.1 ether)));
        vm.expectRevert(abi.encodeWithSelector(Operators.BondTooLow.selector, 0, 10 ether));
        submit(again);
    }

    // Forced inclusion

    function test_inbox_aRecentEntryMayWaitForTheNextBatch() public {
        fundedAndFinal(2 ether, 1 ether);
        forceExitAs(alice, dave, 1 ether, 0);
        vm.warp(block.timestamp + 599);
        submit(build(one(stepTransfer(bob, carol, 0.5 ether))));
        assertEq(gov.batchCount(), 2);
    }

    function test_inbox_refusesABatchThatLeavesAnOverdueEntry() public {
        fundedAndFinal(2 ether, 1 ether);
        uint64 k = forceExitAs(alice, dave, 1 ether, 0);
        vm.warp(block.timestamp + 600);
        Built memory b = build(one(stepTransfer(bob, carol, 0.5 ether)));
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.InboxOverdue.selector, k));
        submit(b);
    }

    function test_inbox_aBacklogMustFillWholeBatches() public {
        for (uint256 i; i < 5; ++i) {
            depositAs(alice, 1 ether);
        }
        vm.warp(block.timestamp + 600);
        Step memory s0 = stepInbox(0);
        Step memory s1 = stepInbox(1);
        Step memory s2 = stepInbox(2);
        Step memory s3 = stepInbox(3);

        Built memory short_ = build(three(s0, s1, s2));
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.InboxOverdue.selector, 3));
        submit(short_);

        submit(build(four(s0, s1, s2, s3)));
        submit(build(two(stepInbox(4), stepTransfer(alice, bob, 1 ether))));
        assertEq(gov.headInboxEnd(), 5);
    }

    // Attestations and finality

    function test_finality_takesTheLongWaitWithoutAnAttestation() public {
        uint64 k = depositAs(alice, 2 ether);
        submit(build(one(stepInbox(k))));
        vm.warp(block.timestamp + 3600);
        assertFalse(gov.isFinal(0));
        vm.warp(block.timestamp + 86400 - 3600 - 1);
        assertFalse(gov.isFinal(0));
        vm.warp(block.timestamp + 1);
        assertTrue(gov.isFinal(0));
    }

    function test_finality_anAttestationShortensTheWait() public {
        uint64 k = depositAs(alice, 2 ether);
        submit(build(one(stepInbox(k))));
        attestAs(w1, 0);
        assertEq(gov.attestedCount(), 1);
        assertEq(gov.getBatch(0).attester, w1);
        vm.warp(block.timestamp + 3599);
        assertFalse(gov.isFinal(0));
        vm.warp(block.timestamp + 1);
        assertTrue(gov.isFinal(0));
    }

    function test_attest_aReaderCannotVouch() public {
        uint64 k = depositAs(alice, 2 ether);
        submit(build(one(stepInbox(k))));
        Batch memory b0 = gov.getBatch(0);
        bytes memory key = pk(auditor);
        bytes memory sig = sign(auditor, Texts.attest(address(gov), auditor, 0, b0.postState, b0.dataHash));
        vm.expectRevert(abi.encodeWithSelector(Operators.NotOperator.selector, auditor));
        ops.attest(0, auditor, key, sig);
    }

    function test_attest_refusesOutOfOrderStrangersAndBadSignatures() public {
        uint64 k = depositAs(alice, 2 ether);
        submit(build(one(stepInbox(k))));
        submit(build(one(stepTransfer(alice, bob, 1 ether))));
        Batch memory b1 = gov.getBatch(1);
        Batch memory b0 = gov.getBatch(0);
        bytes memory w1Key = pk(w1);

        bytes memory sig1 = sign(w1, Texts.attest(address(gov), w1, 1, b1.postState, b1.dataHash));
        vm.expectRevert(abi.encodeWithSelector(Operators.NoSuchBatch.selector, 1));
        ops.attest(1, w1, w1Key, sig1);

        bytes memory bobKey = pk(bob);
        bytes memory bobSig = sign(bob, Texts.attest(address(gov), bob, 0, b0.postState, b0.dataHash));
        vm.expectRevert(abi.encodeWithSelector(Operators.NotOperator.selector, bob));
        ops.attest(0, bob, bobKey, bobSig);

        bytes memory wrongState = sign(w1, Texts.attest(address(gov), w1, 0, b1.postState, b0.dataHash));
        vm.expectRevert(Operators.BadSignature.selector);
        ops.attest(0, w1, w1Key, wrongState);

        attestAs(w1, 0);
        attestAs(w2, 1);
        bytes memory beyond = sign(w1, Texts.attest(address(gov), w1, 2, b1.postState, b1.dataHash));
        vm.expectRevert(abi.encodeWithSelector(Operators.NoSuchBatch.selector, 2));
        ops.attest(2, w1, w1Key, beyond);
    }

    // Payouts

    function test_payout_anExitToAnyAddressIsPaidAfterFinality() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 2 ether);
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        Opening memory o = opening(b, e, 0);

        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotFinal.selector, 1));
        gov.claimPayout(1, o);

        vm.warp(block.timestamp + 3600);
        vm.expectEmit(address(gov));
        emit Governor.PayoutQueued(0, dave, 2 ether);
        vm.expectEmit(address(gov));
        emit ExitGovernor.ExitClaimed(0, 1, 0);
        gov.claimPayout(1, o);

        drain();
        assertEq(dave.balance, 2 ether);
        assertEq(gov.escrow(), 4 ether);
    }

    function test_payout_refusesTransfersOverclaimsAndDoubleClaims() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        Built memory b = build(two(t, e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);

        Opening memory transferLeaf = opening(b, t, 0);
        vm.expectRevert(Governor.NothingToClaim.selector);
        gov.claimPayout(1, transferLeaf);

        Opening memory o = opening(b, e, 1);
        o.payAmount = 2 ether;
        vm.expectRevert(ExitGovernor.ProofMismatch.selector);
        gov.claimPayout(1, o);

        o.payAmount = 1 ether;
        gov.claimPayout(1, o);
        vm.expectRevert(ExitGovernor.AlreadyClaimed.selector);
        gov.claimPayout(1, o);
    }

    function test_forcedExit_takesEffectAndPaysOut() public {
        fundedAndFinal(5 ether, 1 ether);
        uint64 k = forceExitAs(alice, dave, 2 ether, 0);
        Step memory f = stepInbox(k);
        assertEq(f.payTo, dave);
        assertEq(f.payAmount, 2 ether);
        Built memory b = build(one(f));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        gov.claimPayout(1, opening(b, f, 0));
        drain();
        assertEq(dave.balance, 2 ether);
    }

    function test_forcedExit_withAStaleNonceChangesNothing() public {
        fundedAndFinal(5 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 1 ether))));
        uint64 k = forceExitAs(alice, dave, 2 ether, 0);
        Step memory f = stepInbox(k);
        assertEq(f.payAmount, 0);
        assertEq(digest(f.pre), digest(f.post));
        Built memory b = build(one(f));
        submit(b);

        Opening memory o = opening(b, f, 0);
        bytes memory key = pk(alice);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeTransition(2, o, f.pre, f.post, f.body, f.first, f.second, key);
    }

    // Fraud proofs

    function test_fraud_aMintedBalanceIsRejectedAndTheBondSplitWithTheReserve() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        _touch(seq);
        acct[seq].balance += 3 ether;
        t.post = current();
        Built memory b = build(one(t));
        submit(b);

        uint256 before = challenger.balance;
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.WRONG_POST_STATE, 10 ether);
        challenge(1, b, t, 0);
        assertEq(gov.batchCount(), 1);
        assertEq(ops.bondOf(seq), 0);
        assertEq(challenger.balance - before, 5 ether);
        assertEq(gov.escrow(), 3 ether, "a slash leaves the escrow alone");
        assertEq(gov.reserve(), 5 ether);
    }

    function test_fraud_totalsThatBalanceButAreWrong() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.supply -= 1 ether;
        t.post.exited += 1 ether;
        Built memory b = build(one(t));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.WRONG_POST_STATE, 10 ether);
        challenge(1, b, t, 0);
    }

    function test_fraud_aPayoutRedirectedToTheSequencer() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.WRONG_PAYOUT, 10 ether);
        challenge(1, b, e, 0);
    }

    function test_fraud_aPayoutAttachedToATransfer() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        (t.payTo, t.payAmount) = (seq, 1 ether);
        Built memory b = build(one(t));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.WRONG_PAYOUT, 10 ether);
        challenge(1, b, t, 0);
    }

    function test_fraud_aDepositCreditedToTheWrongAccount() public {
        uint64 k = depositAs(alice, 2 ether);
        Step memory d = stepInbox(k);
        acct[alice].balance -= 2 ether;
        _touch(bob);
        acct[bob].balance += 2 ether;
        d.post = current();
        Built memory b = build(one(d));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(0, challenger, Fraud.WRONG_POST_STATE, 10 ether);
        challenge(0, b, d, 0);
    }

    function test_fraud_aForcedExitTreatedAsANoOp() public {
        fundedAndFinal(5 ether, 1 ether);
        uint64 k = forceExitAs(alice, dave, 2 ether, 0);
        Step memory f;
        f.body = TxBody(Hashing.KIND_FORCED, address(0), address(0), 0, 0, 0, k, "", 0);
        f.txHash = Hashing.inboxTxHash(k);
        f.pre = current();
        f.post = f.pre;
        f.first = proofOf(alice);
        Built memory b = build(one(f));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.WRONG_POST_STATE, 10 ether);
        challenge(1, b, f, 0);
    }

    function test_fraud_aUserTransactionInAnInboxSlot() public {
        fundedAndFinal(5 ether, 1 ether);
        uint64 k = depositAs(carol, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Step memory d = stepInbox(k);
        Built memory b = build(two(t, d));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.INVALID_TX, 10 ether);
        challenge(1, b, t, 0);
    }

    function test_fraud_aSignatureFromTheWrongKey() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        bytes memory text = txText(Hashing.KIND_TRANSFER, alice, bob, 1 ether, 0, 0);
        t.body.signature = sign(bob, text);
        t.txHash = Hashing.userTxHash(text, t.body.signature);
        Built memory b = build(one(t));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.INVALID_TX, 10 ether);
        challenge(1, b, t, 0);
    }

    function test_fraud_anExitBelowTheMinimum() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory e = stepExitAnyway(alice, dave, 0.05 ether);
        Built memory b = build(one(e));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.INVALID_TX, 10 ether);
        challenge(1, b, e, 0);
    }

    function test_fraud_aRejectionUndoesLaterAttestations() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(one(t));
        submit(b);
        attestAs(w1, 1);
        assertEq(gov.attestedCount(), 2);
        challenge(1, b, t, 0);
        assertEq(gov.attestedCount(), 1);
    }

    function test_challenge_theChallengersOwnMistakesRevert() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(one(t));
        submit(b);
        Opening memory o = opening(b, t, 0);
        bytes memory aliceKey = pk(alice);
        bytes memory bobKey = pk(bob);

        StateOpening memory wrongPre = StateOpening(t.pre.accountsRoot, t.pre.supply + 1, t.pre.exited);
        vm.expectRevert(Adjudicator.BadOpening.selector);
        gov.challengeTransition(1, o, wrongPre, t.post, t.body, t.first, t.second, aliceKey);

        vm.expectRevert(abi.encodeWithSelector(Adjudicator.WrongKey.selector, alice));
        gov.challengeTransition(1, o, t.pre, t.post, t.body, t.first, t.second, bobKey);

        AccountProof memory wrongFirst = t.second;
        vm.expectRevert(Adjudicator.ProofMismatch.selector);
        gov.challengeTransition(1, o, t.pre, t.post, t.body, wrongFirst, t.second, aliceKey);

        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeTransition(1, o, t.pre, t.post, t.body, t.first, t.second, aliceKey);
    }

    /// A final batch proven wrong stays, but its signer and voucher are slashed and payouts freeze.
    function test_challenge_aFinalStateLieClosesTheRollupBeforeIt() public {
        fundedAndFinal(2 ether, 1 ether);
        bytes32 sound = gov.getBatch(0).accountsRoot;
        uint64 soundInboxEnd = gov.getBatch(0).inboxEnd;
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(one(t));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        assertTrue(gov.isFinal(1));
        Opening memory o = opening(b, t, 0);
        bytes memory key = pk(alice);
        uint256 escrowBefore = gov.escrow();
        uint256 before = challenger.balance;

        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchConvicted(1, challenger, Fraud.WRONG_POST_STATE, 2 * BOND);
        vm.expectEmit(address(hatch));
        emit Hatch.HatchOpened(1, soundInboxEnd, sound);
        vm.prank(challenger);
        gov.challengeTransition(1, o, t.pre, t.post, t.body, t.first, t.second, key);
        assertEq(gov.batchCount(), 1, "the lie and everything after it are gone");
        assertTrue(gov.hatchOpen());
        assertEq(hatch.root(), sound);
        assertEq(ops.bondOf(seq), 0);
        assertEq(ops.bondOf(w1), 0);
        assertEq(challenger.balance - before, BOND);
        assertEq(gov.escrow() - escrowBefore, BOND, "the reserve backs the balances that remain");
        assertEq(gov.reserve(), 0);
        assertEq(ops.hatchPool(), 0, "no bond is forfeited to the pool: the slash already paid");

        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NoSuchBatch.selector, 1));
        vm.prank(challenger);
        gov.challengeTransition(1, o, t.pre, t.post, t.body, t.first, t.second, key);
    }

    // Links and data

    function test_link_aBrokenChain() public {
        fundedAndFinal(2 ether, 1 ether);
        Step[] memory steps = two(stepTransfer(alice, bob, 0.5 ether), stepTransfer(bob, carol, 0.5 ether));
        steps[1].pre = steps[0].pre;
        Built memory b = build(steps);
        submit(b);
        Opening memory x = opening(b, steps[0], 0);
        Opening memory y = opening(b, steps[1], 1);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.BROKEN_CHAIN, 10 ether);
        vm.prank(challenger);
        gov.challengeLink(1, Fraud.LINK_GAP, x, y);
    }

    function test_link_aBadStart() public {
        fundedAndFinal(2 ether, 1 ether);
        Step[] memory steps = two(stepTransfer(alice, bob, 0.5 ether), stepTransfer(bob, carol, 0.5 ether));
        Built memory b = build(steps);
        steps[0].pre.supply += 1;
        b.leaves[0] = leafOf(steps[0], 0);
        relink(b);
        submit(b);
        Opening memory x = opening(b, steps[0], 0);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.BAD_START, 10 ether);
        vm.prank(challenger);
        gov.challengeLink(1, Fraud.LINK_START, x, x);
    }

    function test_link_aBadEnd() public {
        fundedAndFinal(2 ether, 1 ether);
        Step[] memory steps = two(stepTransfer(alice, carol, 0.1 ether), stepTransfer(carol, bob, 0.1 ether));
        Built memory b = build(steps);
        steps[1].post.supply += 1;
        b.leaves[1] = leafOf(steps[1], 1);
        relink(b);
        submit(b);
        Opening memory last = opening(b, steps[1], 1);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.BAD_END, 10 ether);
        vm.prank(challenger);
        gov.challengeLink(1, Fraud.LINK_END, last, last);
    }

    function test_link_anEmptyLeafAndAnHonestChain() public {
        fundedAndFinal(2 ether, 1 ether);
        Step[] memory steps = three(
            stepTransfer(alice, bob, 0.5 ether), stepTransfer(bob, carol, 0.5 ether), stepTransfer(carol, alice, 0.1 ether)
        );
        Built memory b = build(steps);
        Opening memory x = opening(b, steps[0], 0);
        Opening memory y = opening(b, steps[1], 1);
        b.leaves[2] = bytes32(0);
        relink(b);
        submit(b);

        x.proof = leafProof(b.leaves, 0);
        y.proof = leafProof(b.leaves, 1);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeLink(1, Fraud.LINK_GAP, x, y);

        Opening memory empty = Opening(2, 0, 0, 0, address(0), 0, 0, leafProof(b.leaves, 2));
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.EMPTY_LEAF, 10 ether);
        vm.prank(challenger);
        gov.challengeLink(1, Fraud.LINK_EMPTY, empty, empty);
    }

    function test_data_aPlaintextThatDoesNotRebuildTheTransitions() public {
        fundedAndFinal(2 ether, 1 ether);
        Built memory b = build(one(stepTransfer(alice, bob, 1 ether)));
        b.plaintext = abi.encode(new PlainTransition[](0));
        b.header.plaintextHash = keccak256(abi.encodePacked("EG.plain.v3", b.salt, b.plaintext));
        b.signature = signHeader(b.header);
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.DATA_MISMATCH, 10 ether);
        vm.prank(challenger);
        gov.challengeData(1, b.salt, b.plaintext);
    }

    function test_data_anHonestPlaintextAndAWrongOne() public {
        fundedAndFinal(2 ether, 1 ether);
        Built memory b = build(two(stepTransfer(alice, bob, 1 ether), stepExit(bob, dave, 0.5 ether)));
        submit(b);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeData(1, b.salt, b.plaintext);
        bytes memory other = abi.encode(new PlainTransition[](0));
        vm.expectRevert(ExitGovernor.PlaintextMismatch.selector);
        gov.challengeData(1, b.salt, other);
    }

    // Data availability

    function test_reveal_anUnreadableBatchMustBeRevealed() public {
        fundedAndFinal(2 ether, 1 ether);
        Built memory b = build(one(stepTransfer(alice, bob, 1 ether)));
        submit(b);
        alarm(w2, 1, gov.REASON_DATA_UNAVAILABLE());
        assertEq(gov.getBatch(1).revealDeadline, block.timestamp + 1800);
        assertEq(gov.blockedFrom(), 1);

        vm.warp(block.timestamp + 86400);
        assertFalse(gov.isFinal(1));
        gov.revealPlaintext(1, b.salt, b.plaintext);
        assertEq(gov.blockedFrom(), type(uint64).max);
        assertTrue(gov.isFinal(1));
    }

    function test_reveal_anUnansweredDemandRejectsTheBatch() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 1 ether))));
        alarm(w2, 1, gov.REASON_DATA_UNAVAILABLE());
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NoRevealPending.selector, 1));
        gov.rejectUnrevealed(1);
        vm.warp(block.timestamp + 1801);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, address(this), Fraud.UNREVEALED, 10 ether);
        gov.rejectUnrevealed(1);
    }

    function test_reveal_anAttestedBatchCannotBeForcedOpen() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 1 ether))));
        attestAs(w1, 1);
        alarm(w2, 1, gov.REASON_DATA_UNAVAILABLE());
        assertEq(gov.getBatch(1).revealDeadline, 0);
        assertEq(gov.blockedFrom(), type(uint64).max);
        assertGt(gov.frozenUntil(), block.timestamp);
    }

    // Watchers and the budget

    function test_freeze_stopsPayoutsUntilEveryWatcherResumes() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        gov.claimPayout(1, opening(b, e, 0));

        alarm(w1, 0, gov.REASON_MANUAL());
        vm.expectRevert(abi.encodeWithSelector(Governor.PayoutsFrozen.selector, block.timestamp + 21600));
        gov.processQueue(10);

        address[] memory one_ = new address[](1);
        one_[0] = w1;
        bytes[] memory pks = new bytes[](1);
        pks[0] = pk(w1);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = sign(w1, Texts.resume(address(gov), w1, gov.freezeCount()));
        vm.expectRevert(Governor.BadQuorum.selector);
        gov.resume(one_, pks, sigs);

        quorumResume();
        drain();
        assertEq(dave.balance, 1 ether);
    }

    function test_alarm_refusesAReplayedSequence() public {
        alarm(w1, 0, gov.REASON_MANUAL());
        bytes memory key = pk(w1);
        bytes memory sig = sign(w1, Texts.alarm(address(gov), w1, 0, 3, 0));
        vm.expectRevert(abi.encodeWithSelector(Governor.BadSequence.selector, 1));
        gov.raiseAlarm(w1, 0, 3, 0, key, sig);
    }

    function test_veto_dropsAQueuedClaimWhileFrozen() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        uint256 id = gov.claimPayout(1, opening(b, e, 0));
        alarm(w2, 1, gov.REASON_INVARIANT());
        quorumVeto(id);
        quorumResume();
        drain();
        assertEq(dave.balance, 0);
        assertEq(gov.escrow(), 6 ether);
    }

    function test_budget_paysNoFasterThanTheBucket() public {
        fundedAndFinal(50 ether, 50 ether);
        Step memory e = stepExit(alice, dave, 10 ether);
        Built memory b = build(one(e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        gov.claimPayout(1, opening(b, e, 0));

        vm.warp(block.timestamp + 1 days);
        assertEq(gov.processQueue(10), 2 ether);
        assertEq(gov.processQueue(10), 0);
        vm.warp(block.timestamp + 3 minutes);
        assertEq(gov.processQueue(10), 0.98 ether);
    }

    function test_budget_aRefusedPayoutIsCreditedAndTheQueueMoves() public {
        fundedAndFinal(5 ether, 5 ether);
        Refuser r = new Refuser(gov);
        Step memory first = stepExit(alice, address(r), 0.1 ether);
        Step memory second = stepExit(bob, dave, 0.1 ether);
        Built memory b = build(two(first, second));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);
        gov.claimPayout(1, opening(b, first, 0));
        gov.claimPayout(1, opening(b, second, 1));
        drain();
        assertEq(gov.owed(address(r)), 0.1 ether);
        assertEq(dave.balance, 0.1 ether);
        r.setAccept(true);
        r.pull();
        assertEq(address(r).balance, 0.1 ether);
    }

    // The escape hatch

    function test_hatch_staysShutWhileTheSequencerKeepsUp() public {
        fundedAndFinal(2 ether, 1 ether);
        vm.expectRevert(Hatch.HatchNotDue.selector);
        hatch.open();
        forceExitAs(alice, dave, 1 ether, 0);
        vm.warp(block.timestamp + 7199);
        vm.expectRevert(Hatch.HatchNotDue.selector);
        hatch.open();
    }

    /// A full batch may leave an overdue entry waiting, so the hatch can be due while the newest
    /// vouched batch is not yet final.
    function test_hatch_waitsForTheNewestVouchedBatchToBeFinal() public {
        ExitGovernor.Config memory c = config();
        c.maxTxsPerBatch = 2;
        deploy(c);
        fundedAndFinal(2 ether, 1 ether);
        uint64 k1 = depositAs(carol, 1 ether);
        uint64 k2 = depositAs(carol, 1 ether);
        depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 6000);
        submit(build(two(stepInbox(k1), stepInbox(k2))));
        attestAs(w1, 1);
        vm.warp(block.timestamp + 1200);
        vm.expectRevert(abi.encodeWithSelector(Hatch.NotFinal.selector, 1));
        hatch.open();
        vm.warp(block.timestamp + 2400);
        hatch.open();
        assertEq(hatch.batches(), 2);
    }

    function test_hatch_everyBalanceLeavesThroughTheBudget() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 0.5 ether);
        Step memory e = stepExit(bob, dave, 0.2 ether);
        Built memory b = build(two(t, e));
        submit(b);
        attestAs(w1, 1);
        vm.warp(block.timestamp + 3600);

        uint64 k = depositAs(carol, 1 ether);
        forceExitAs(alice, dave, 1 ether, 1);
        vm.warp(block.timestamp + 7200);
        hatch.open();
        assertEq(hatch.root(), accountsRoot());
        assertEq(hatch.inboxEnd(), k);

        _refusedAfterTheHatch(b);

        AccountProof memory pa = proofOf(alice);
        AccountProof memory pb = proofOf(bob);
        uint256 aliceBefore = alice.balance;
        uint256 bobBefore = bob.balance;
        uint256 carolBefore = carol.balance;
        hatch.hatchExit(pa);
        vm.expectRevert(Hatch.NothingToClaim.selector);
        hatch.hatchExit(pa);
        pb.balance += 1 ether;
        vm.expectRevert(Hatch.ProofMismatch.selector);
        hatch.hatchExit(pb);
        pb.balance -= 1 ether;
        hatch.hatchExit(pb);

        hatch.refundDeposit(k);
        vm.expectRevert(abi.encodeWithSelector(Hatch.NoSuchEntry.selector, 0));
        hatch.refundDeposit(0);
        vm.expectRevert(Hatch.NothingToClaim.selector);
        hatch.refundDeposit(k + 1);

        gov.claimPayout(1, opening(b, e, 1));
        drain();
        assertEq(alice.balance - aliceBefore, 1.5 ether);
        assertEq(bob.balance - bobBefore, 1.3 ether);
        assertEq(carol.balance - carolBefore, 1 ether);
        assertEq(dave.balance, 0.2 ether);
        assertEq(gov.escrow(), 0);
    }

    // Helpers

    function _refusedAfterTheHatch(Built memory b) internal {
        vm.prank(alice);
        vm.expectRevert(ExitGovernor.HatchIsOpen.selector);
        gov.deposit{value: 1 ether}(bytes32(uint256(1)), "");

        bytes memory key = pk(alice);
        bytes memory sig = sign(alice, exitText(alice, dave, 0.5 ether, 1));
        vm.expectRevert(ExitGovernor.HatchIsOpen.selector);
        gov.forceTx(Hashing.KIND_EXIT, alice, dave, 0.5 ether, 1, 0, key, sig);

        bytes memory seqKey = pk(seq);
        vm.expectRevert(ExitGovernor.HatchIsOpen.selector);
        gov.submitBatch(b.header, seqKey, b.signature, b.sealedPayload);

        bytes memory w1Key = pk(w1);
        vm.expectRevert(abi.encodeWithSelector(Operators.NoSuchBatch.selector, 2));
        ops.attest(2, w1, w1Key, sig);
    }

    function four(Step memory a, Step memory b, Step memory c, Step memory d) internal pure returns (Step[] memory s) {
        s = new Step[](4);
        (s[0], s[1], s[2], s[3]) = (a, b, c, d);
    }

    /// Recompute the transitions root and the signature from edited leaves, keeping the header's state.
    function relink(Built memory b) internal view {
        b.header.transitionsRoot = Hashing.transitionsRootOf(b.leaves);
        b.signature = signHeader(b.header);
    }


    function drain() internal {
        for (uint256 i; i < 400 && gov.queueHead() < gov.claimCount(); ++i) {
            vm.warp(block.timestamp + 10 minutes);
            gov.processQueue(16);
        }
        assertEq(gov.queueHead(), gov.claimCount());
    }
}
