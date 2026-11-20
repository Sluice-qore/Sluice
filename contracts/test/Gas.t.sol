// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {console} from "forge-std/Test.sol";
import {ExitGovernor} from "../src/ExitGovernor.sol";
import {PlainTransition} from "../src/Types.sol";
import {Harness} from "./utils/Harness.sol";

/// The diana RPC caps eth_call and eth_estimateGas at 5,000,000 gas
/// (evidence/2026-11-20-rpc-gas-cap.txt), so every call must fit with room to spare.
/// Cost = 21,000 + calldata (4 per zero byte, 16 per other byte) + the call's execution gas.
/// The precompile stand-ins are cheaper than the real pqcVerify (25,000 + 8 per input byte,
/// about 90,000 here), so 100,000 is added per signature check.
contract GasTest is Harness {
    uint256 constant CAP = 5_000_000;
    uint256 constant RECIPIENTS = 3; // two watchers and the auditor
    uint256 constant REAL_VERIFY = 100_000;

    function fullBatch(uint256 n) internal returns (Built memory b) {
        vm.prank(alice);
        gov.deposit{value: 100 ether}();
        submit(build(one(stepDeposit(0)), 1));
        Step[] memory steps = new Step[](n);
        for (uint256 i; i < n; ++i) {
            steps[i] = stepTransfer(alice, bob, 1 ether);
        }
        b = build(steps, 1);
        // A hybrid QoreSeal envelope of salt || plaintext: 56 + 1,664 per recipient + 32 + plaintext.
        b.sealedPayload = new bytes(56 + 1664 * RECIPIENTS + 32 + b.plaintext.length);
        for (uint256 i; i < b.sealedPayload.length; ++i) {
            b.sealedPayload[i] = 0xab;
        }
        b.header.dataHash = keccak256(b.sealedPayload);
        b.signature = signHeader(b.header);
    }

    function cost(string memory what, bytes memory cd) internal returns (uint256 t) {
        uint256 g = gasleft();
        (bool ok,) = address(gov).call(cd);
        uint256 exec = g - gasleft();
        require(ok, "call failed");
        uint256 calldataGas;
        for (uint256 i; i < cd.length; ++i) {
            calldataGas += cd[i] == 0 ? 4 : 16;
        }
        t = 21_000 + calldataGas + exec;
        console.log(what, t);
    }

    function test_gas_submit16() public {
        Built memory b = fullBatch(16);
        bytes memory cd = abi.encodeCall(ExitGovernor.submitBatch, (b.header, pk(seq), b.signature, b.sealedPayload));
        assertLt(cost("submitBatch, 16 txs", cd) + REAL_VERIFY, CAP);
    }

    function test_gas_challengeData16() public {
        Built memory b = fullBatch(16);
        PlainTransition[] memory p = abi.decode(b.plaintext, (PlainTransition[]));
        p[15].amount = 2 ether;
        b.plaintext = abi.encode(p);
        b.header.plaintextHash = keccak256(abi.encodePacked("EG.plain.v1", b.salt, b.plaintext));
        b.signature = signHeader(b.header);
        submit(b);
        bytes memory cd = abi.encodeCall(ExitGovernor.challengeData, (1, b.salt, b.plaintext));
        assertLt(cost("challengeData, 16 txs", cd), CAP);
    }
}
