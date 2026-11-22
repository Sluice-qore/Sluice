// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Operators} from "../src/Operators.sol";
import {PQKeys} from "../src/governor/PQKeys.sol";
import {Batch, Fraud, Opening} from "../src/Types.sol";
import {Texts} from "../src/lib/Texts.sol";
import {Harness} from "./utils/Harness.sol";

/// Version 5 (SPEC.md sections 10 to 12, 15 and 17): every duty has a stake, readers can force out
/// data they were not given, and the contracts accept each call only from the one that may make it.
contract StakesAndReadersTest is Harness {
    // Vouching

    function test_vouch_aVoucherIsSlashedWithTheSigner() public {
        fundedAndFinal(2 ether, 1 ether);
        Step memory t = stepTransfer(alice, bob, 1 ether);
        t.post.accountsRoot = keccak256("minted");
        Built memory b = build(one(t));
        submit(b);
        attestAs(w1, 1);
        uint256 before = challenger.balance;

        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, challenger, Fraud.WRONG_POST_STATE, 2 * BOND);
        challenge(1, b, t, 0);
        assertEq(ops.bondOf(seq), 0);
        assertEq(ops.bondOf(w1), 0, "vouching for a lie costs the voucher's bond");
        assertEq(ops.bondOf(w2), BOND);
        assertEq(challenger.balance - before, BOND);
    }

    function test_vouch_needsABond() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        ops.withdrawBond(w2);
        Batch memory bt = gov.getBatch(1);
        bytes memory key = pk(w2);
        bytes memory sig = sign(w2, Texts.attest(address(gov), w2, 1, bt.postState, bt.dataHash));
        vm.expectRevert(abi.encodeWithSelector(Operators.BondTooLow.selector, 0, BOND));
        ops.attest(1, w2, key, sig);
    }

    // Late proofs

    /// The lie pays itself; nobody catches it in its window; once final, its payout is claimed. A
    /// late proof convicts the batch: the bonds are slashed and payouts freeze, so both watchers veto
    /// the claim before the queue reaches it.
    function test_late_aConvictionFreezesPayoutsSoTheLieCanBeVetoed() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        vm.warp(block.timestamp + 86400);
        assertTrue(gov.isFinal(1));
        uint256 claimId = gov.claimPayout(1, opening(b, e, 0));

        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchConvicted(1, challenger, Fraud.WRONG_PAYOUT, BOND);
        challenge(1, b, e, 0);
        assertEq(gov.batchCount(), 2);
        assertGt(gov.frozenUntil(), block.timestamp);
        quorumVeto(claimId);
        (, bool vetoed,,) = gov.claims(claimId);
        assertTrue(vetoed);
    }

    // The bond keeps up with the escrow

    function test_bond_theMinimumGrowsWithTheEscrow() public {
        ExitGovernor.Config memory c = config();
        c.bondBps = 2000;
        deploy(c);
        fundedAndFinal(2 ether, 1 ether);
        assertEq(ops.minBond(), BOND, "the floor, while the escrow is small");

        uint64 k = depositAs(carol, 60 ether);
        uint256 needed = (63 ether * 2000) / 10_000;
        assertEq(ops.minBond(), needed);
        Built memory b = build(one(stepInbox(k)));
        vm.expectRevert(abi.encodeWithSelector(Operators.BondTooLow.selector, BOND, needed));
        submit(b);

        ops.postBond{value: needed - BOND}(seq);
        submit(b);
        assertEq(gov.batchCount(), 2);
    }

    // The hatch pays its way

    function test_hatch_paysWhoeverCarriesTheAccountsOut() public {
        fundedAndFinal(2 ether, 1 ether);
        uint64 k = depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 7200);
        gov.openHatch();
        assertEq(ops.hatchPool(), BOND);

        uint256 before = challenger.balance;
        vm.startPrank(challenger);
        gov.hatchExit(proofOf(alice));
        gov.hatchExit(proofOf(bob));
        gov.refundDeposit(k);
        vm.stopPrank();
        assertEq(challenger.balance - before, 3 * (BOND / 20));
        assertEq(ops.hatchPool(), BOND - 3 * (BOND / 20));
    }

    // Readers

    function demandAs(address r, uint64 b) internal {
        bytes32 data = gov.getBatch(b).dataHash;
        gov.demandReveal(b, r, pk(r), sign(r, Texts.demand(address(gov), r, b, data)));
    }

    function test_reader_demandsDataWithoutFreezingPayouts() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        uint64 frozen = gov.frozenUntil();

        vm.expectEmit(address(gov));
        emit ExitGovernor.DataDemanded(1, reader);
        demandAs(reader, 1);
        assertGt(gov.getBatch(1).revealDeadline, 0, "the sequencer must reveal");
        assertEq(gov.blockedFrom(), 1);
        assertEq(gov.frozenUntil(), frozen, "payouts do not freeze");

        vm.warp(block.timestamp + 1801);
        vm.expectEmit(address(gov));
        emit ExitGovernor.BatchRejected(1, address(this), Fraud.UNREVEALED, BOND);
        gov.rejectUnrevealed(1);
    }

    function test_reader_cannotForceOpenAVouchedForBatch() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        attestAs(w1, 1);
        demandAs(auditor, 1);
        assertEq(gov.getBatch(1).revealDeadline, 0);
    }

    function test_reader_refusals() public {
        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        bytes32 data = gov.getBatch(1).dataHash;

        bytes memory w1Key = pk(w1);
        bytes memory w1Sig = sign(w1, Texts.demand(address(gov), w1, 1, data));
        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NotReader.selector, w1));
        gov.demandReveal(1, w1, w1Key, w1Sig);

        bytes memory key = pk(reader);
        bytes memory otherData = sign(reader, Texts.demand(address(gov), reader, 1, keccak256("other")));
        vm.expectRevert(PQKeys.BadSignature.selector);
        gov.demandReveal(1, reader, key, otherData);

        bytes memory sig = sign(reader, Texts.demand(address(gov), reader, 1, data));
        bytes memory auditorKey = pk(auditor);
        vm.expectRevert(abi.encodeWithSelector(PQKeys.WrongKey.selector, reader));
        gov.demandReveal(1, reader, auditorKey, sig);

        vm.expectRevert(abi.encodeWithSelector(ExitGovernor.NoSuchBatch.selector, 2));
        gov.demandReveal(2, reader, key, sig);
    }

    // Who may call what

    function test_boundary_onlyTheGovernorDrivesTheOperatorsContract() public {
        vm.expectRevert(Operators.NotGovernor.selector);
        ops.signBatch(0);
        vm.expectRevert(Operators.NotGovernor.selector);
        ops.slash(seq, w1);
        vm.expectRevert(Operators.NotGovernor.selector);
        ops.take(seq, 1 ether);
        vm.expectRevert(Operators.NotGovernor.selector);
        ops.closeOut();
        vm.expectRevert(Operators.NotGovernor.selector);
        ops.rewardHatch(challenger);
        vm.expectRevert(Operators.NotGovernor.selector);
        ops.setCourt(challenger);
        vm.prank(address(gov));
        vm.expectRevert(Operators.CourtSet.selector);
        ops.setCourt(challenger);
        assertEq(ops.bondOf(seq), BOND);
    }

    function test_boundary_onlyTheOperatorsContractPaysOrRecordsVouches() public {
        (bool ok, bytes memory ret) = address(gov).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(bytes4(ret), ExitGovernor.NotOperators.selector);

        fundedAndFinal(2 ether, 1 ether);
        submit(build(one(stepTransfer(alice, bob, 0.5 ether))));
        vm.expectRevert(ExitGovernor.NotOperators.selector);
        gov.recordAttest(1, w1);
        vm.expectRevert(ExitGovernor.NotCourt.selector);
        gov.payPromise(seq, bob, 1 ether);
    }
}
