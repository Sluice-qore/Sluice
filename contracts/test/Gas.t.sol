// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {console} from "forge-std/Test.sol";
import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Hatch} from "../src/Hatch.sol";
import {Operators} from "../src/Operators.sol";
import {AccountProof, Batch, Opening, PlainTransition} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {Texts} from "../src/lib/Texts.sol";
import {Harness} from "./utils/Harness.sol";

/// The diana RPC caps eth_call and eth_estimateGas at 5,000,000 gas
/// (evidence/2026-11-20-rpc-gas-cap.txt), so every call must fit with room to spare.
/// Cost = 21,000 + calldata (4 per zero byte, 16 per other byte) + the call's execution gas.
/// The precompile stand-ins are cheaper than the real pqcVerify (25,000 + 8 per input byte,
/// about 90,000 here), so 100,000 is added per signature check.
contract GasTest is Harness {
    uint256 constant CAP = 5_000_000;
    uint256 constant RECIPIENTS = 5; // the three operators and the two readers
    uint256 constant REAL_VERIFY = 100_000;
    uint32 constant FULL = 32;

    function setUp() public override {
        super.setUp();
        ExitGovernor.Config memory c = config();
        c.maxTxsPerBatch = FULL;
        deploy(c);
    }

    function fullBatch(uint256 n) internal returns (Built memory b) {
        fundedAndFinal(100 ether, 1 ether);
        Step[] memory steps = new Step[](n);
        for (uint256 i; i < n; ++i) {
            steps[i] = i % 2 == 0 ? stepTransfer(alice, bob, 1 ether) : stepExit(alice, dave, 1 ether);
        }
        b = build(steps);
        // A QoreSeal envelope of salt || plaintext: about 56 + 1,664 per recipient + 32 + plaintext.
        b.sealedPayload = new bytes(56 + 1664 * RECIPIENTS + 32 + b.plaintext.length);
        for (uint256 i; i < b.sealedPayload.length; ++i) {
            b.sealedPayload[i] = 0xab;
        }
        b.header.dataHash = keccak256(b.sealedPayload);
        b.signature = signHeader(b.header);
    }

    function cost(string memory what, address target, bytes memory cd) internal returns (uint256 t) {
        uint256 g = gasleft();
        (bool ok,) = target.call(cd);
        uint256 exec = g - gasleft();
        require(ok, "call failed");
        uint256 calldataGas;
        for (uint256 i; i < cd.length; ++i) {
            calldataGas += cd[i] == 0 ? 4 : 16;
        }
        t = 21_000 + calldataGas + exec;
        console.log(what, t);
    }

    function test_gas_submitFull() public {
        Built memory b = fullBatch(FULL);
        bytes memory cd = abi.encodeCall(ExitGovernor.submitBatch, (b.header, pk(seq), b.signature, b.sealedPayload));
        assertLt(cost("submitBatch, 32 txs", address(gov), cd) + REAL_VERIFY, CAP);
    }

    function test_gas_challengeDataFull() public {
        Built memory b = fullBatch(FULL);
        PlainTransition[] memory p = abi.decode(b.plaintext, (PlainTransition[]));
        p[FULL - 1].amount = 2 ether;
        b.plaintext = abi.encode(p);
        b.header.plaintextHash = keccak256(abi.encodePacked("EG.plain.v3", b.salt, b.plaintext));
        b.signature = signHeader(b.header);
        submit(b);
        bytes memory cd = abi.encodeCall(ExitGovernor.challengeData, (1, b.salt, b.plaintext));
        assertLt(cost("challengeData, 32 txs", address(gov), cd), CAP);
    }

    function test_gas_challengeTransition() public {
        fundedAndFinal(5 ether, 1 ether);
        Step memory e = stepExit(alice, dave, 1 ether);
        e.payTo = seq;
        Built memory b = build(one(e));
        submit(b);
        Opening memory o = opening(b, e, 0);
        bytes memory cd =
            abi.encodeCall(ExitGovernor.challengeTransition, (1, o, e.pre, e.post, e.body, e.first, e.second, pk(alice)));
        assertLt(cost("challengeTransition, exit", address(gov), cd) + REAL_VERIFY, CAP);
    }

    function test_gas_userPaths() public {
        fundedAndFinal(5 ether, 1 ether);
        bytes memory sig = sign(alice, exitText(alice, dave, 1 ether, 0));
        cost(
            "forceTx, exit",
            address(gov),
            abi.encodeCall(ExitGovernor.forceTx, (Hashing.KIND_EXIT, alice, dave, 1 ether, 0, 0, pk(alice), sig))
        );

        Step memory f = stepInbox(2);
        Step memory e = stepExit(bob, dave, 0.5 ether);
        Built memory b = build(two(f, e));
        submit(b);
        Batch memory bt = gov.getBatch(1);
        bytes memory att = sign(w1, Texts.attest(address(gov), w1, 1, bt.postState, bt.dataHash));
        cost("attest", address(ops), abi.encodeCall(Operators.attest, (1, w1, pk(w1), att)));

        vm.warp(block.timestamp + 3600);
        cost("claimPayout", address(gov), abi.encodeCall(ExitGovernor.claimPayout, (1, opening(b, e, 1))));

        depositAs(carol, 1 ether);
        vm.warp(block.timestamp + 7200);
        hatch.open();
        AccountProof memory p = proofOf(alice);
        cost("hatchExit", address(hatch), abi.encodeCall(Hatch.hatchExit, (p)));
    }
}
