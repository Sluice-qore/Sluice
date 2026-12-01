// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Operators} from "../src/Operators.sol";
import {PromiseCourt} from "../src/PromiseCourt.sol";
import {PQKeys} from "../src/governor/PQKeys.sol";
import {Fraud} from "../src/Types.sol";
import {Texts} from "../src/lib/Texts.sol";
import {Harness} from "./utils/Harness.sol";

/// Standby operators (SPEC.md section 17): a bonded watcher takes over a silent or unbonded
/// sequencer, each operator answers for its own batches and promises, and a replaced operator gets
/// its bond back once nothing it signed or vouched for can cost it.
contract OperatorsTest is Harness {
    uint256 constant FINE = BOND / 10;

    PromiseCourt court;

    function setUp() public override {
        super.setUp();
        court = PromiseCourt(gov.promiseCourt());
    }

    function takeOverAs(address operator) internal {
        uint64 e = ops.era();
        ops.takeOver(operator, pk(operator), sign(operator, Texts.takeover(address(gov), operator, e)));
        active = operator;
    }

    /// A forced exit of nothing from the operator's own account: invalid, so a no-op, but a batch must take it.
    function probe(address operator) internal returns (uint64) {
        return forceExitAs(operator, operator, 0, 0);
    }

    function test_takeover_aSilentSequencerIsReplacedAndPaysTheReplacement() public {
        fundedAndFinal(2 ether, 1 ether);
        uint64 k = probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY - 1);
        bytes memory key = pk(w1);
        bytes memory sig = sign(w1, Texts.takeover(address(gov), w1, 0));
        vm.expectRevert(Operators.TakeoverNotDue.selector);
        ops.takeOver(w1, key, sig);

        vm.warp(block.timestamp + 1);
        vm.expectEmit(address(ops));
        emit Operators.SequencerReplaced(1, seq, w1, 1, FINE);
        ops.takeOver(w1, key, sig);
        assertEq(ops.sequencer(), w1);
        active = w1;
        assertEq(ops.era(), 1);
        assertEq(ops.replacedAt(seq), block.timestamp);
        assertEq(ops.bondOf(seq), BOND - FINE, "silence costs the fine");
        assertEq(ops.bondOf(w1), BOND + FINE, "and pays the replacement");

        // The old sequencer's key no longer signs batches; the new one's does, and the batch records it.
        Step memory p = stepInbox(k);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Built memory old = buildAs(seq, two(p, t));
        vm.expectRevert(abi.encodeWithSelector(PQKeys.WrongKey.selector, w1));
        gov.submitBatch(old.header, pk(seq), old.signature, old.sealedPayload);
        Built memory b = build(two(p, t));
        submit(b);
        assertEq(gov.getBatch(1).signer, w1);
        assertEq(p.post.accountsRoot, p.pre.accountsRoot, "the probe changes nothing");
    }

    function test_takeover_refusals() public {
        fundedAndFinal(2 ether, 1 ether);
        probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY);

        bytes memory aliceSig = sign(alice, Texts.takeover(address(gov), alice, 0));
        vm.expectRevert(abi.encodeWithSelector(Operators.NotOperator.selector, alice));
        ops.takeOver(alice, pk(alice), aliceSig);
        bytes memory seqSig = sign(seq, Texts.takeover(address(gov), seq, 0));
        vm.expectRevert(abi.encodeWithSelector(Operators.NotOperator.selector, seq));
        ops.takeOver(seq, pk(seq), seqSig);

        // watcher-1 vouched only for final batch 0, so it may take its bond out a day after the vouch.
        vm.warp(ops.lastBackedAt(w1) + 86400);
        ops.withdrawBond(w1);
        bytes memory key = pk(w1);
        bytes memory sig = sign(w1, Texts.takeover(address(gov), w1, 0));
        vm.expectRevert(abi.encodeWithSelector(Operators.BondTooLow.selector, 0, BOND));
        ops.takeOver(w1, key, sig);

        ops.postBond{value: BOND}(w1);
        bytes memory wrongEra = sign(w1, Texts.takeover(address(gov), w1, 1));
        vm.expectRevert(Operators.BadSignature.selector);
        ops.takeOver(w1, key, wrongEra);
        bytes memory w2Key = pk(w2);
        vm.expectRevert(Operators.WrongKey.selector);
        ops.takeOver(w1, w2Key, sig);
        ops.takeOver(w1, key, sig);
    }

    function test_takeover_needsSomethingWaiting() public {
        fundedAndFinal(2 ether, 1 ether);
        vm.warp(block.timestamp + 10 days);
        bytes memory key = pk(w1);
        bytes memory sig = sign(w1, Texts.takeover(address(gov), w1, 0));
        vm.expectRevert(Operators.TakeoverNotDue.selector);
        ops.takeOver(w1, key, sig);
    }

    function test_takeover_theClockRestartsForTheNewSequencer() public {
        fundedAndFinal(2 ether, 1 ether);
        probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        takeOverAs(w1);

        // The same entry still waits, but the new sequencer gets its own takeoverDelay.
        bytes memory key = pk(w2);
        bytes memory sig = sign(w2, Texts.takeover(address(gov), w2, 1));
        vm.expectRevert(Operators.TakeoverNotDue.selector);
        ops.takeOver(w2, key, sig);
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        // A takeover signed for an earlier era does not replay.
        bytes memory stale = sign(w2, Texts.takeover(address(gov), w2, 0));
        vm.expectRevert(Operators.BadSignature.selector);
        ops.takeOver(w2, key, stale);
        ops.takeOver(w2, key, sig);
        assertEq(ops.sequencer(), w2);

        // The first sequencer is an operator too, and can come back the same way, if bonded.
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        ops.postBond{value: FINE}(seq);
        takeOverAs(seq);
        assertEq(ops.sequencer(), seq);
        assertEq(ops.era(), 3);
    }

    function test_takeover_anUnbondedSequencerIsReplacedAtOnce_withoutAFine() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        _touch(seq);
        acct[seq].balance += 3 ether;
        t.post = current();
        Built memory b = build(one(t));
        submit(b);
        challenge(1, b, t, 0);
        assertEq(ops.bondOf(seq), 0);

        vm.expectEmit(address(ops));
        emit Operators.SequencerReplaced(1, seq, w1, 2, 0);
        takeOverAs(w1);
        assertEq(ops.bondOf(w1), BOND);
    }

    function test_fraud_slashesOnlyTheBatchSigner() public {
        fundedAndFinal(2 ether, 1 ether);
        probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        takeOverAs(w1);
        submit(build(one(stepInbox(2))));

        Step memory t = stepTransfer(alice, bob, 1 ether);
        _touch(w1);
        acct[w1].balance += 3 ether;
        t.post = current();
        Built memory b = build(one(t));
        submit(b);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(2, challenger, Fraud.WRONG_POST_STATE, BOND + FINE);
        challenge(2, b, t, 0);
        assertEq(ops.bondOf(w1), 0);
        assertEq(ops.bondOf(seq), BOND - FINE);
    }

    function test_attest_nobodyVouchesForTheirOwnBatch() public {
        fundedAndFinal(2 ether, 1 ether);
        probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        takeOverAs(w1);
        submit(build(one(stepInbox(2))));
        bytes32 post = gov.getBatch(1).postState;
        bytes32 data = gov.getBatch(1).dataHash;
        bytes memory key = pk(w1);
        bytes memory sig = sign(w1, Texts.attest(address(gov), w1, 1, post, data));
        vm.expectRevert(abi.encodeWithSelector(Operators.NotOperator.selector, w1));
        ops.attest(1, w1, key, sig);
        attestAs(w2, 1);
    }

    function test_promise_keptByTheNextSequencer_brokenOnesPaidByTheirSigner() public {
        fundedAndFinal(2 ether, 1 ether);
        uint64 by = uint64(block.timestamp) + TAKEOVER_DELAY + 60;
        bytes32 lost = keccak256("a transfer nobody batched");

        uint64 k = probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        takeOverAs(w1);
        Step memory p = stepInbox(k);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        Built memory b = build(two(p, t));
        submit(b);

        vm.warp(by + 1);
        bytes32 kept = claimAs(seq, t.txHash, bob, 1 ether, 2, by);
        court.answerPromise(kept, 1, opening(b, t, 1));
        bytes32 broken = claimAs(seq, lost, carol, 2 ether, 2, by);
        assertEq(court.openClaims(seq), 1);
        vm.warp(block.timestamp + ANSWER_WINDOW + 1);
        assertEq(court.settlePromise(broken), 2 ether);
        assertEq(ops.bondOf(seq), BOND - FINE - 2 ether);
        assertEq(ops.bondOf(w1), BOND + FINE);
        assertEq(court.openClaims(seq), 0);
    }

    function test_promise_onlyAnOperatorsPromiseCounts() public {
        fundedAndFinal(2 ether, 1 ether);
        uint64 by = uint64(block.timestamp) + 60;
        bytes32 txHash = keccak256("tx");
        bytes memory key = pk(alice);
        bytes memory sig = sign(alice, Texts.promiseText(address(gov), alice, txHash, bob, 1 ether, 1, by));
        vm.warp(by + 1);
        vm.expectRevert(PromiseCourt.BadPromise.selector);
        court.claimPromise(alice, txHash, bob, 1 ether, 1, by, key, sig);
    }

    function test_bond_anyoneMayPostForAnOperatorOnly() public {
        vm.expectEmit(address(ops));
        emit Operators.BondPosted(w2, address(this), 1 ether, BOND + 1 ether);
        ops.postBond{value: 1 ether}(w2);
        vm.expectRevert(abi.encodeWithSelector(Operators.NotOperator.selector, alice));
        ops.postBond{value: 1 ether}(alice);
    }

    function test_withdraw_anOperatorThatNeverSequencedOrVouchedGetsItsBondAtOnce() public {
        uint256 before = w2.balance;
        vm.expectEmit(address(ops));
        emit Operators.BondWithdrawn(w2, BOND);
        ops.withdrawBond(w2);
        assertEq(w2.balance - before, BOND);
        vm.expectRevert(Operators.NothingToClaim.selector);
        ops.withdrawBond(w2);
    }

    function test_withdraw_theActiveSequencerCannot() public {
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(seq);
    }

    /// The batch is final an hour after the vouch, but the voucher's bond stays a day.
    function test_withdraw_aVoucherStaysADayAfterItsVouch() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        attestAs(w2, 1);
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(w2);
        vm.warp(block.timestamp + 3600);
        assertTrue(gov.isFinal(1));
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(w2);
        vm.warp(block.timestamp + 86400 - 3600);
        ops.withdrawBond(w2);
        assertEq(ops.bondOf(w2), 0);
    }

    function test_withdraw_aReplacedSequencerWaitsForItsBatchesAndClaims() public {
        fundedAndFinal(2 ether, 1 ether);
        // A batch the old sequencer signed that nobody vouched for: final only after slowPeriod.
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        uint64 by = uint64(block.timestamp) + 60;
        probe(w1);
        vm.warp(block.timestamp + TAKEOVER_DELAY);
        takeOverAs(w1);
        bytes32 id = claimAs(seq, keccak256("lost"), carol, 1 ether, 9, by);

        vm.warp(ops.replacedAt(seq) + 86400 - 1);
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(seq);
        vm.warp(ops.replacedAt(seq) + 86400);
        assertTrue(gov.isFinal(1));
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(seq);

        court.settlePromise(id);
        uint256 before = seq.balance;
        ops.withdrawBond(seq);
        assertEq(seq.balance - before, BOND - FINE - 1 ether);
        assertEq(ops.bondOf(seq), 0);
    }

    function test_hatch_forfeitsTheLastSequencersBond() public {
        fundedAndFinal(2 ether, 1 ether);
        forceExitAs(alice, alice, 1 ether, 0);
        vm.warp(block.timestamp + 7200);
        hatch.open();
        assertEq(ops.bondOf(seq), 0);
        assertEq(ops.hatchPool(), BOND);
        vm.expectRevert(Operators.BondLocked.selector);
        ops.withdrawBond(seq);
        vm.warp(block.timestamp + 86400);
        vm.expectRevert(Operators.NothingToClaim.selector);
        ops.withdrawBond(seq);

        // The watchers, which never sequenced, keep theirs.
        ops.withdrawBond(w2);
        bytes memory key = pk(w1);
        bytes memory sig = sign(w1, Texts.takeover(address(gov), w1, 0));
        vm.expectRevert(Operators.HatchIsOpen.selector);
        ops.takeOver(w1, key, sig);
    }

    function claimAs(address signer, bytes32 txHash, address to, uint256 amount, uint64 batchIndex, uint64 by)
        internal
        returns (bytes32)
    {
        bytes memory sig = sign(signer, Texts.promiseText(address(gov), signer, txHash, to, amount, batchIndex, by));
        return court.claimPromise(signer, txHash, to, amount, batchIndex, by, pk(signer), sig);
    }

    /// A batch signed by a given operator rather than the active one.
    function buildAs(address signer, Step[] memory steps) internal view returns (Built memory out) {
        out = build(steps);
        out.signature = sign(signer, Texts.batch(address(gov), out.header));
    }
}
