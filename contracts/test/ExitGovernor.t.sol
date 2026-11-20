// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Adjudicator} from "../src/Adjudicator.sol";
import {ExitGovernor} from "../src/ExitGovernor.sol";
import {AccountProof, Fraud, Opening, PlainTransition, TxBody} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {PQC} from "../src/lib/PQC.sol";
import {Texts} from "../src/lib/Texts.sol";
import {MockPqcKeyStatus} from "./mocks/MockPQC.sol";
import {Harness} from "./utils/Harness.sol";

contract Receiver {
    ExitGovernor public gov;
    bool public accept;

    constructor(ExitGovernor g) {
        gov = g;
    }

    function setAccept(bool a) external {
        accept = a;
    }

    function depositToGov() external payable {
        gov.deposit{value: msg.value}();
    }

    function withdraw() external {
        gov.withdrawOwed();
    }

    receive() external payable {
        require(accept, "refused");
    }
}

contract ExitGovernorTest is Harness {
    function deposit(address who, uint256 amount) internal returns (Step memory s) {
        vm.prank(who);
        gov.deposit{value: amount}();
        s = stepDeposit(uint64(gov.depositCount() - 1));
    }

    /// Deposit and settle it in its own batch.
    function funded(address who, uint256 amount) internal {
        Step memory s = deposit(who, amount);
        submit(build(one(s), uint64(gov.depositCount())));
    }

    function settle() internal {
        vm.warp(block.timestamp + gov.challengePeriod());
    }

    function claim(address who, uint64 b) internal returns (uint256) {
        AccountProof memory p = proofOf(who);
        return gov.claimExit(who, b, p.balance, p.nonce, p.exitTotal, p.siblings);
    }

    // Keys

    function test_constructor_bindsSequencerAndWatcherKeys() public view {
        assertEq(gov.keyHash(seq), keccak256(pk(seq)));
        assertEq(gov.keyHash(w1), keccak256(pk(w1)));
        assertEq(gov.keyHash(w2), keccak256(pk(w2)));
        assertEq(gov.signingPrefix(), bytes("qorechain-msg-v1|qorechain-diana|"));
    }

    function test_constructor_refusesKeyWithoutProvenPossession() public {
        MockPqcKeyStatus(KEY_STATUS).set(seq, true, 1, pk(seq), false);
        vm.expectRevert(abi.encodeWithSelector(PQC.KeyNotUsable.selector, seq));
        new ExitGovernor(config());
    }

    function test_constructor_refusesInactiveKeyStatusPrecompile() public {
        vm.etch(KEY_STATUS, "");
        vm.expectRevert(abi.encodeWithSelector(PQC.PrecompileUnavailable.selector, KEY_STATUS));
        new ExitGovernor(config());
    }

    function test_constructor_refusesChainIdThatCouldBreakThePrefix() public {
        ExitGovernor.Config memory c = config();
        c.chainId = "qorechain|diana";
        vm.expectRevert(ExitGovernor.BadConfig.selector);
        new ExitGovernor(c);
    }

    // Deposits

    function test_deposit_queuesAndBindsTheDepositorsKey() public {
        deposit(alice, 5 ether);
        (address to, uint256 amount) = gov.depositQueue(0);
        assertEq(to, alice);
        assertEq(amount, 5 ether);
        assertEq(gov.escrow(), 5 ether);
        assertEq(gov.keyHash(alice), keccak256(pk(alice)));
    }

    function test_deposit_refusesDustAndSmallAmounts() public {
        vm.startPrank(alice);
        vm.expectRevert(ExitGovernor.BadAmount.selector);
        gov.deposit{value: 1 ether + 1}();
        vm.expectRevert(ExitGovernor.BadAmount.selector);
        gov.deposit{value: 0.5 ether}();
        vm.stopPrank();
    }

    function test_deposit_refusesAccountWithoutRegisteredKey() public {
        address nobody = makeAddr("nobody");
        vm.deal(nobody, 10 ether);
        vm.prank(nobody);
        vm.expectRevert(abi.encodeWithSelector(PQC.KeyNotUsable.selector, nobody));
        gov.deposit{value: 1 ether}();
    }

    // Batch submission

    function test_submit_acceptsSignedBatch() public {
        funded(alice, 10 ether);
        assertEq(gov.batchCount(), 1);
        assertEq(gov.headRoot(), root());
        assertEq(gov.headDepositsEnd(), 1);
    }

    function test_submit_refusesSignatureFromAnotherKey() public {
        Step memory s = deposit(alice, 10 ether);
        Built memory b = build(one(s), 1);
        b.signature = sign(alice, "anything");
        vm.expectRevert(ExitGovernor.BadSignature.selector);
        submit(b);
    }

    function test_submit_refusesSignatureForAnotherChain() public {
        Step memory s = deposit(alice, 10 ether);
        Built memory b = build(one(s), 1);
        Texts.BatchFields memory f = Texts.BatchFields(
            b.header.index,
            b.header.prevRoot,
            b.header.postRoot,
            b.header.transitionsRoot,
            b.header.txCount,
            b.header.depositsStart,
            b.header.depositsEnd,
            b.header.dataHash,
            b.header.plaintextHash
        );
        b.signature = FakeSign.withPrefix(pk(seq), "qorechain-msg-v1|qorechain-vladi|", Texts.batch(address(gov), f));
        vm.expectRevert(ExitGovernor.BadSignature.selector);
        submit(b);
    }

    function test_submit_refusesPubkeyThatIsNotTheBoundOne() public {
        Step memory s = deposit(alice, 10 ether);
        Built memory b = build(one(s), 1);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.WrongKey.selector, seq));
        gov.submitBatch(b.header, pk(w1), b.signature, b.sealedPayload);
    }

    function test_submit_inactiveVerifyPrecompileIsNotAVerdict() public {
        Step memory s = deposit(alice, 10 ether);
        Built memory b = build(one(s), 1);
        vm.etch(VERIFY, "");
        vm.expectRevert(abi.encodeWithSelector(PQC.PrecompileUnavailable.selector, VERIFY));
        submit(b);
    }

    function test_submit_refusesInconsistentHeaders() public {
        Step memory s = deposit(alice, 10 ether);
        Built memory b = build(one(s), 1);

        Built memory bad = b;
        bad.header.index = 1;
        vm.expectRevert(ExitGovernor.BadHeader.selector);
        submit(bad);

        bad = build(one(s), 1);
        bad.header.prevRoot = keccak256("other");
        vm.expectRevert(ExitGovernor.BadHeader.selector);
        submit(bad);

        bad = build(one(s), 2);
        vm.expectRevert(ExitGovernor.BadHeader.selector);
        submit(bad);

        bad = build(one(s), 1);
        bad.sealedPayload = "other payload";
        vm.expectRevert(ExitGovernor.BadHeader.selector);
        submit(bad);
    }

    // Exits

    function test_exit_isPaidThroughTheBudget() public {
        funded(alice, 100 ether);
        submit(build(one(stepExit(alice, 30 ether)), 1));
        settle();
        claim(alice, 1);

        uint256 before = alice.balance;
        gov.processQueue(10);
        // Capacity is 2% of the 100 QOR escrow.
        assertEq(alice.balance - before, 2 ether);

        for (uint256 i; i < 200 && gov.queueHead() == 0; ++i) {
            vm.warp(block.timestamp + 6 minutes);
            gov.processQueue(10);
        }
        assertEq(alice.balance - before, 30 ether);
        assertEq(gov.escrow(), 70 ether);
    }

    function test_exit_cannotBeClaimedBeforeFinality() public {
        funded(alice, 10 ether);
        submit(build(one(stepExit(alice, 5 ether)), 1));
        AccountProof memory p = proofOf(alice);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotFinal.selector, uint64(1)));
        gov.claimExit(alice, 1, p.balance, p.nonce, p.exitTotal, p.siblings);
    }

    function test_exit_cannotBeClaimedTwice() public {
        funded(alice, 10 ether);
        submit(build(one(stepExit(alice, 5 ether)), 1));
        settle();
        claim(alice, 1);
        AccountProof memory p = proofOf(alice);
        vm.expectRevert(ExitGovernor.NothingToClaim.selector);
        gov.claimExit(alice, 1, p.balance, p.nonce, p.exitTotal, p.siblings);
    }

    function test_queue_isFirstComeFirstServed() public {
        Step memory da = deposit(alice, 100 ether);
        Step memory db = deposit(bob, 100 ether);
        submit(build(two(da, db), 2));
        submit(build(two(stepExit(alice, 3 ether), stepExit(bob, 3 ether)), 2));
        settle();
        claim(bob, 1);
        claim(alice, 1);

        uint256 a0 = alice.balance;
        uint256 b0 = bob.balance;
        gov.processQueue(10); // 4 QOR of budget: bob first in line
        assertEq(bob.balance - b0, 3 ether);
        assertEq(alice.balance - a0, 1 ether);
    }

    function test_failedPayout_isCreditedAndQueueMovesOn() public {
        Receiver r = new Receiver(gov);
        _register(address(r));
        r.depositToGov{value: 10 ether}();
        Step memory dr = stepDeposit(0);
        Step memory db = deposit(bob, 10 ether);
        submit(build(two(dr, db), 2));
        submit(build(two(stepExit(address(r), 0.1 ether), stepExit(bob, 0.1 ether)), 2));
        settle();
        claim(address(r), 1);
        claim(bob, 1);

        uint256 b0 = bob.balance;
        gov.processQueue(10);
        assertEq(gov.owed(address(r)), 0.1 ether);
        assertEq(bob.balance - b0, 0.1 ether);

        r.setAccept(true);
        r.withdraw();
        assertEq(address(r).balance, 0.1 ether);
    }

    // Freeze, resume, veto

    function test_alarm_freezesPayoutsUntilQuorumResumes() public {
        funded(alice, 100 ether);
        submit(build(one(stepExit(alice, 1 ether)), 1));
        settle();
        claim(alice, 1);

        alarm(w1, 1, gov.REASON_MANUAL());
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.PayoutsFrozen.selector, gov.frozenUntil()));
        gov.processQueue(10);

        quorumResume();
        uint256 before = alice.balance;
        gov.processQueue(10);
        assertEq(alice.balance - before, 1 ether);
    }

    function test_alarm_refusesNonWatcherBadSignatureAndReplay() public {
        bytes memory byAlice = sign(alice, Texts.alarm(address(gov), alice, 0, 3, 0));
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotWatcher.selector, alice));
        gov.raiseAlarm(alice, 0, 3, 0, pk(alice), byAlice);

        bytes memory forged = sign(w2, Texts.alarm(address(gov), w1, 0, 3, 0));
        vm.expectRevert(ExitGovernor.BadSignature.selector);
        gov.raiseAlarm(w1, 0, 3, 0, pk(w1), forged);

        bytes memory sig = sign(w1, Texts.alarm(address(gov), w1, 0, 3, 0));
        gov.raiseAlarm(w1, 0, 3, 0, pk(w1), sig);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.BadSequence.selector, uint64(1)));
        gov.raiseAlarm(w1, 0, 3, 0, pk(w1), sig);
    }

    function test_resume_needsQuorumAndTheCurrentFreeze() public {
        alarm(w1, 0, 3);
        address[] memory ws = new address[](1);
        bytes[] memory pks = new bytes[](1);
        bytes[] memory sigs = new bytes[](1);
        (ws[0], pks[0], sigs[0]) = (w1, pk(w1), sign(w1, Texts.resume(address(gov), w1, 1)));
        vm.expectRevert(ExitGovernor.BadQuorum.selector);
        gov.resume(ws, pks, sigs);

        // Signatures for freeze 1 cannot lift freeze 2.
        address[] memory both = sortedWatchers();
        bytes[] memory pk2 = new bytes[](2);
        bytes[] memory sig2 = new bytes[](2);
        for (uint256 i; i < 2; ++i) {
            pk2[i] = pk(both[i]);
            sig2[i] = sign(both[i], Texts.resume(address(gov), both[i], 1));
        }
        alarm(w2, 0, 3);
        vm.expectRevert(ExitGovernor.BadSignature.selector);
        gov.resume(both, pk2, sig2);
    }

    function test_veto_dropsAClaimWhileFrozen() public {
        funded(alice, 100 ether);
        Step memory db = deposit(bob, 100 ether);
        submit(build(two(db, stepExit(alice, 1 ether)), 2));
        settle();
        uint256 id = claim(alice, 1);

        alarm(w1, 1, gov.REASON_INVARIANT());
        quorumVeto(id);
        quorumResume();

        uint256 before = alice.balance;
        gov.processQueue(10);
        assertEq(alice.balance, before);
        assertEq(gov.queueHead(), 1);
        assertEq(gov.escrow(), 200 ether);
    }

    // Fraud: transitions

    function test_fraud_wrongPostRootOnDeposit() public {
        Step memory s = deposit(alice, 10 ether);
        s.post = keccak256("not the real root");
        Built memory b = build(one(s), 1);
        submit(b);

        uint256 c0 = challenger.balance;
        vm.prank(challenger);
        gov.challengeTransition(0, opening(b, s, 0), s.body, s.first, s.second, "");

        assertEq(gov.batchCount(), 0);
        assertEq(gov.bond(), 0);
        assertEq(challenger.balance - c0, 5 ether);
        assertEq(gov.escrow(), 15 ether);
    }

    function test_fraud_signatureOverDifferentAmount() public {
        funded(alice, 10 ether);
        Step memory s = stepTransfer(alice, bob, 2 ether);
        s.body.signature = sign(alice, Texts.transfer(address(gov), alice, bob, 3 ether, 0));
        s.txHash = Hashing.userTxHash(Texts.transfer(address(gov), alice, bob, 2 ether, 0), s.body.signature);
        Built memory b = build(one(s), 1);
        submit(b);

        vm.prank(challenger);
        gov.challengeTransition(1, opening(b, s, 0), s.body, s.first, s.second, pk(alice));
        assertEq(gov.batchCount(), 1);
    }

    function test_fraud_transferFromAccountWithoutBoundKey() public {
        funded(alice, 10 ether);
        submit(build(one(stepTransfer(alice, carol, 4 ether)), 1)); // carol never bound a key
        Step memory s = stepTransfer(carol, bob, 1 ether);
        Built memory b = build(one(s), 1);
        submit(b);

        vm.prank(challenger);
        gov.challengeTransition(2, opening(b, s, 0), s.body, s.first, s.second, pk(carol));
        assertEq(gov.batchCount(), 2);
    }

    function test_fraud_overspendIsInvalid() public {
        funded(alice, 10 ether);
        bytes memory text = Texts.transfer(address(gov), alice, bob, 50 ether, 0);
        Step memory s;
        s.body = TxBody(Hashing.KIND_TRANSFER, alice, bob, 50 ether, 0, 0, sign(alice, text));
        s.txHash = Hashing.userTxHash(text, s.body.signature);
        s.pre = root();
        s.post = keccak256("whatever the sequencer claimed");
        s.first = proofOf(alice);
        s.second = proofOf(bob);
        Built memory b = build(one(s), 1);
        submit(b);

        vm.prank(challenger);
        gov.challengeTransition(1, opening(b, s, 0), s.body, s.first, s.second, pk(alice));
        assertEq(gov.batchCount(), 1);
    }

    function test_fraud_honestTransitionCannotBeRejected() public {
        funded(alice, 10 ether);
        Step memory s = stepTransfer(alice, bob, 2 ether);
        Built memory b = build(one(s), 1);
        submit(b);

        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeTransition(1, opening(b, s, 0), s.body, s.first, s.second, pk(alice));
    }

    function test_fraud_wrongPubkeyFromChallengerIsNotFraud() public {
        funded(alice, 10 ether);
        Step memory s = stepTransfer(alice, bob, 2 ether);
        Built memory b = build(one(s), 1);
        submit(b);

        vm.expectRevert(abi.encodeWithSelector(Adjudicator.WrongKey.selector, alice));
        gov.challengeTransition(1, opening(b, s, 0), s.body, s.first, s.second, pk(bob));
    }

    function test_fraud_inactivePrecompileIsNotFraud() public {
        funded(alice, 10 ether);
        Step memory s = stepTransfer(alice, bob, 2 ether);
        Built memory b = build(one(s), 1);
        submit(b);

        vm.etch(VERIFY, "");
        vm.expectRevert(abi.encodeWithSelector(PQC.PrecompileUnavailable.selector, VERIFY));
        gov.challengeTransition(1, opening(b, s, 0), s.body, s.first, s.second, pk(alice));
    }

    function test_fraud_finalBatchCannotBeChallenged() public {
        Step memory s = deposit(alice, 10 ether);
        s.post = keccak256("wrong");
        Built memory b = build(one(s), 1);
        submit(b);
        settle();

        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.BatchIsFinal.selector, uint64(0)));
        gov.challengeTransition(0, opening(b, s, 0), s.body, s.first, s.second, "");
    }

    function test_fraud_rollsBackLaterBatches() public {
        funded(alice, 10 ether);
        bytes32 goodRoot = gov.headRoot();

        Step memory bad = stepTransfer(alice, bob, 1 ether);
        bad.post = keccak256("wrong");
        Built memory b1 = build(one(bad), 1);
        submit(b1);
        Step memory later = stepTransfer(alice, bob, 1 ether);
        later.pre = bad.post;
        submit(build(one(later), 1));
        assertEq(gov.batchCount(), 3);

        gov.challengeTransition(1, opening(b1, bad, 0), bad.body, bad.first, bad.second, pk(alice));
        assertEq(gov.batchCount(), 1);
        assertEq(gov.headRoot(), goodRoot);
        assertEq(gov.headDepositsEnd(), 1);
    }

    function test_rejectedSequencerCannotSubmitUntilRebonded() public {
        Step memory s = deposit(alice, 10 ether);
        s.post = keccak256("wrong");
        Built memory b = build(one(s), 1);
        submit(b);
        gov.challengeTransition(0, opening(b, s, 0), s.body, s.first, s.second, "");

        Built memory again = build(one(s), 1);
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.BondTooLow.selector, 0, 10 ether));
        submit(again);

        vm.prank(seq);
        gov.postBond{value: 10 ether}();
        submit(again);
        assertEq(gov.batchCount(), 1);
    }

    // Fraud: links

    function test_link_badStartBadEndAndBrokenChain() public {
        funded(alice, 10 ether);
        Step memory t1 = stepTransfer(alice, bob, 1 ether);
        Step memory t2 = stepTransfer(alice, bob, 1 ether);
        Step memory t3 = stepTransfer(alice, bob, 1 ether);

        uint256 snap = vm.snapshotState();
        t2.pre = keccak256("gap");
        Built memory b = build(three(t1, t2, t3), 1);
        submit(b);
        gov.challengeLink(1, Fraud.LINK_GAP, opening(b, t1, 0), opening(b, t2, 1));
        assertEq(gov.batchCount(), 1);

        vm.revertToState(snap);
        t2.pre = t1.post;
        Built memory honest = build(three(t1, t2, t3), 1);
        honest.header.postRoot = keccak256("end");
        honest.signature = signHeader(honest.header);
        submit(honest);
        gov.challengeLink(1, Fraud.LINK_END, opening(honest, t3, 2), opening(honest, t3, 2));
        assertEq(gov.batchCount(), 1);
    }

    function test_link_emptyLeafInsideTxCount() public {
        funded(alice, 10 ether);
        Step memory t1 = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(one(t1), 1);
        // Claim two transitions while committing only one leaf.
        b.header.txCount = 2;
        bytes32[] memory leaves = new bytes32[](2);
        leaves[0] = b.leaves[0];
        b.header.transitionsRoot = Hashing.transitionsRootOf(leaves);
        b.header.postRoot = t1.post;
        b.signature = signHeader(b.header);
        submit(b);

        Opening memory empty = Opening(1, 0, 0, 0, leafProof(leaves, 1));
        gov.challengeLink(1, Fraud.LINK_EMPTY, empty, empty);
        assertEq(gov.batchCount(), 1);
    }

    function test_link_honestBatchHasNoBrokenLink() public {
        funded(alice, 10 ether);
        Step memory t1 = stepTransfer(alice, bob, 1 ether);
        Step memory t2 = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(two(t1, t2), 1);
        submit(b);
        (uint8 gap, uint8 start) = (Fraud.LINK_GAP, Fraud.LINK_START);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeLink(1, gap, opening(b, t1, 0), opening(b, t2, 1));
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeLink(1, start, opening(b, t1, 0), opening(b, t1, 0));
    }

    // Fraud: data and reveals

    function test_data_mismatchIsFraud() public {
        funded(alice, 10 ether);
        Step memory t1 = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(one(t1), 1);
        PlainTransition[] memory p = abi.decode(b.plaintext, (PlainTransition[]));
        p[0].amount = 9 ether;
        b.plaintext = abi.encode(p);
        b.header.plaintextHash = keccak256(abi.encodePacked("EG.plain.v1", b.salt, b.plaintext));
        b.signature = signHeader(b.header);
        submit(b);

        gov.challengeData(1, b.salt, b.plaintext);
        assertEq(gov.batchCount(), 1);
    }

    function test_data_undecodablePlaintextIsFraud() public {
        funded(alice, 10 ether);
        Built memory b = build(one(stepTransfer(alice, bob, 1 ether)), 1);
        b.plaintext = "not abi";
        b.header.plaintextHash = keccak256(abi.encodePacked("EG.plain.v1", b.salt, b.plaintext));
        b.signature = signHeader(b.header);
        submit(b);

        gov.challengeData{gas: 5_000_000}(1, b.salt, b.plaintext);
        assertEq(gov.batchCount(), 1);
    }

    function test_data_honestPlaintextIsNotFraud() public {
        funded(alice, 10 ether);
        Built memory b = build(two(stepTransfer(alice, bob, 1 ether), stepExit(alice, 2 ether)), 1);
        submit(b);
        vm.expectRevert(ExitGovernor.NoFraud.selector);
        gov.challengeData(1, b.salt, b.plaintext);
    }

    function test_reveal_unavailableDataBlocksFinalityUntilRevealed() public {
        funded(alice, 10 ether);
        Built memory b = build(one(stepExit(alice, 1 ether)), 1);
        submit(b);
        alarm(w1, 1, gov.REASON_DATA_UNAVAILABLE());

        settle();
        assertTrue(gov.isFinal(0));
        assertFalse(gov.isFinal(1));
        gov.revealPlaintext(1, b.salt, b.plaintext);
        assertTrue(gov.isFinal(1));
    }

    function test_reveal_overdueRevealRejectsTheBatch() public {
        funded(alice, 10 ether);
        Built memory b = build(one(stepExit(alice, 1 ether)), 1);
        submit(b);
        alarm(w1, 1, gov.REASON_DATA_UNAVAILABLE());

        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NoRevealPending.selector, uint64(1)));
        gov.rejectUnrevealed(1);

        vm.warp(block.timestamp + gov.revealWindow() + 1);
        gov.rejectUnrevealed(1);
        assertEq(gov.batchCount(), 1);
        assertEq(gov.blockedFrom(), type(uint64).max);
    }

    // Budget

    function test_budget_capacityAndRefill() public {
        funded(alice, 100 ether);
        (uint256 available, uint256 capacity, uint256 perHour) = gov.budgetNow();
        assertEq(capacity, 2 ether);
        assertEq(perHour, 20 ether);
        assertEq(available, 0);
        vm.warp(block.timestamp + 3 minutes); // 1 QOR of refill
        (available,,) = gov.budgetNow();
        assertEq(available, 1 ether);
        vm.warp(block.timestamp + 1 days);
        (available,,) = gov.budgetNow();
        assertEq(available, 2 ether);
    }
}

library FakeSign {
    function withPrefix(bytes memory pubkey, bytes memory prefix, bytes memory text) internal pure returns (bytes memory sig) {
        sig = new bytes(4627);
        bytes32 tag = keccak256(abi.encodePacked(keccak256(pubkey), keccak256(bytes.concat(prefix, text))));
        assembly {
            mstore(add(sig, 32), tag)
        }
    }
}
