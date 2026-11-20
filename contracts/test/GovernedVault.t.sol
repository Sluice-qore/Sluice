// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GovernedVault} from "../src/examples/GovernedVault.sol";
import {Governor} from "../src/governor/Governor.sol";
import {PQKeys} from "../src/governor/PQKeys.sol";
import {Texts} from "../src/lib/Texts.sol";
import {FakeMLDSA, MockPqcKeyStatus, MockPqcVerify} from "./mocks/MockPQC.sol";

/// The example in docs/GOVERNOR.md: what a contract gets by inheriting Governor.
contract GovernedVaultTest is Test {
    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;

    GovernedVault vault;
    address w1 = makeAddr("watcher-1");
    address w2 = makeAddr("watcher-2");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address relayer = makeAddr("relayer");

    function setUp() public {
        vm.etch(VERIFY, address(new MockPqcVerify()).code);
        vm.etch(KEY_STATUS, address(new MockPqcKeyStatus()).code);
        address[4] memory actors = [w1, w2, alice, bob];
        for (uint256 i; i < actors.length; ++i) {
            MockPqcKeyStatus(KEY_STATUS).set(actors[i], true, 1, FakeMLDSA.pubkeyFor(actors[i]), true);
            vm.deal(actors[i], 100 ether);
        }
        (address a, address b) = w1 < w2 ? (w1, w2) : (w2, w1);
        address[] memory watchers = new address[](2);
        watchers[0] = a;
        watchers[1] = b;
        // 2% at once, 20% an hour, a 6-hour freeze, both watchers to lift it, a 10 QOR floor.
        vault = new GovernedVault("qorechain-diana", watchers, 2, 6 hours, 200, 2000, 10 ether);
    }

    function sign(address who, bytes memory text) internal view returns (bytes memory) {
        return FakeMLDSA.sign(FakeMLDSA.pubkeyFor(who), bytes.concat(vault.signingPrefix(), text));
    }

    function withdraw(address who, address to, uint256 amount) internal returns (uint256) {
        uint64 nonce = vault.nonceOf(who);
        bytes memory sig = sign(who, vault.withdrawText(who, to, amount, nonce));
        vm.prank(relayer);
        return vault.withdraw(who, to, amount, nonce, FakeMLDSA.pubkeyFor(who), sig);
    }

    function test_withdrawal_leavesThroughTheBudget() public {
        vm.prank(alice);
        vault.deposit{value: 50 ether}();
        uint256 id = withdraw(alice, bob, 3 ether);

        // 2% of 50 QOR can leave at once: the bucket fills to 1 QOR within the first 18 minutes.
        vm.warp(block.timestamp + 1 hours);
        uint256 before = bob.balance;
        vault.processQueue(10);
        assertEq(bob.balance - before, 1 ether);
        (,, uint256 amount, uint256 paid) = vault.claims(id);
        assertEq(amount, 3 ether);
        assertEq(paid, 1 ether);

        // Each payout is capped at 2% of what the escrow holds then: 0.98 QOR, 0.9604 QOR, then the rest.
        for (uint256 h; h < 3; ++h) {
            vm.warp(block.timestamp + 1 hours);
            vault.processQueue(10);
        }
        assertEq(bob.balance - before, 3 ether);
        assertEq(vault.queueHead(), 1);
        assertEq(vault.balanceOf(alice), 47 ether);
        assertEq(vault.escrow(), 47 ether);
    }

    function test_withdrawal_needsTheOwnersKey() public {
        vm.prank(alice);
        vault.deposit{value: 5 ether}();
        bytes memory text = vault.withdrawText(alice, bob, 1 ether, 0);

        bytes memory bobsSignature = sign(bob, text);
        vm.expectRevert(PQKeys.BadSignature.selector);
        vault.withdraw(alice, bob, 1 ether, 0, FakeMLDSA.pubkeyFor(alice), bobsSignature);

        vm.expectRevert(abi.encodeWithSelector(PQKeys.WrongKey.selector, alice));
        vault.withdraw(alice, bob, 1 ether, 0, FakeMLDSA.pubkeyFor(bob), bobsSignature);
    }

    function test_withdrawal_cannotBeReplayed() public {
        vm.prank(alice);
        vault.deposit{value: 5 ether}();
        bytes memory sig = sign(alice, vault.withdrawText(alice, bob, 1 ether, 0));
        vault.withdraw(alice, bob, 1 ether, 0, FakeMLDSA.pubkeyFor(alice), sig);
        vm.expectRevert(abi.encodeWithSelector(GovernedVault.BadNonce.selector, 1));
        vault.withdraw(alice, bob, 1 ether, 0, FakeMLDSA.pubkeyFor(alice), sig);
    }

    function test_deposit_needsARegisteredKey() public {
        address nobody = makeAddr("nobody");
        vm.deal(nobody, 1 ether);
        vm.prank(nobody);
        vm.expectRevert();
        vault.deposit{value: 1 ether}();
    }

    function test_alarm_freezesPayouts_andBothWatchersLiftIt() public {
        vm.prank(alice);
        vault.deposit{value: 50 ether}();
        withdraw(alice, bob, 1 ether);
        vm.warp(block.timestamp + 1 hours);

        bytes memory alarmSig = sign(w1, Texts.alarm(address(vault), w1, 0, 3, 0));
        vault.raiseAlarm(w1, 0, 3, 0, FakeMLDSA.pubkeyFor(w1), alarmSig);
        vm.expectRevert(abi.encodeWithSelector(Governor.PayoutsFrozen.selector, uint64(block.timestamp + 6 hours)));
        vault.processQueue(10);

        address[] memory signers = new address[](2);
        bytes[] memory keys = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        (signers[0], signers[1]) = w1 < w2 ? (w1, w2) : (w2, w1);
        for (uint256 i; i < 2; ++i) {
            keys[i] = FakeMLDSA.pubkeyFor(signers[i]);
            sigs[i] = sign(signers[i], Texts.resume(address(vault), signers[i], 1));
        }
        vm.expectRevert(Governor.BadQuorum.selector);
        vault.resume(_one(signers[0]), _oneBytes(keys[0]), _oneBytes(sigs[0]));

        vault.resume(signers, keys, sigs);
        uint256 before = bob.balance;
        vault.processQueue(10);
        assertEq(bob.balance - before, 1 ether);
    }

    function test_veto_dropsAClaim_whileFrozen() public {
        vm.prank(alice);
        vault.deposit{value: 50 ether}();
        uint256 id = withdraw(alice, bob, 1 ether);
        vault.raiseAlarm(w2, 0, 3, 0, FakeMLDSA.pubkeyFor(w2), sign(w2, Texts.alarm(address(vault), w2, 0, 3, 0)));

        address[] memory signers = new address[](2);
        bytes[] memory keys = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        (signers[0], signers[1]) = w1 < w2 ? (w1, w2) : (w2, w1);
        for (uint256 i; i < 2; ++i) {
            keys[i] = FakeMLDSA.pubkeyFor(signers[i]);
            sigs[i] = sign(signers[i], Texts.veto(address(vault), signers[i], id));
        }
        vault.veto(id, signers, keys, sigs);
        (, bool vetoed,,) = vault.claims(id);
        assertTrue(vetoed);
    }

    function _one(address a) private pure returns (address[] memory out) {
        out = new address[](1);
        out[0] = a;
    }

    function _oneBytes(bytes memory b) private pure returns (bytes[] memory out) {
        out = new bytes[](1);
        out[0] = b;
    }
}
