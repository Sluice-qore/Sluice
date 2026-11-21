// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Adjudicator} from "../src/Adjudicator.sol";
import {Fraud} from "../src/Types.sol";

/// Stands in for pqcVerify and accepts every signature: the library's signatures are real ML-DSA-87,
/// which Foundry cannot verify, and the live precompile is checked elsewhere (EVIDENCE row 4).
contract AcceptAll {
    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(true);
    }
}

/// Random batches the TypeScript library built, and random lies in them (vectors/fuzz-v4.bin,
/// written by packages/core/scripts/write-fuzz.ts). For every transition the library judged, the
/// Adjudicator must reach the same verdict: no fraud in an honest transition, fraud in a lying one,
/// and INVALID_TX where the library found the transaction invalid.
contract DifferentialTest is Test {
    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    uint8 constant ANY_FRAUD = 255;
    string constant FILE = "../vectors/fuzz-v4.bin";

    Adjudicator adjudicator;

    function setUp() public {
        vm.etch(VERIFY, address(new AcceptAll()).code);
        adjudicator = new Adjudicator();
    }

    function test_theAdjudicatorAgreesWithTheLibrary() public {
        if (!vm.exists(FILE)) {
            emit log("vectors/fuzz-v4.bin is missing: run pnpm --filter @exitgov/core fuzz");
            vm.skip(true);
        }
        // Megabytes of cases in memory; what this measures is verdicts, not gas.
        vm.pauseGasMetering();
        (bytes[] memory calls, uint8[] memory expects, string[] memory notes) =
            abi.decode(vm.readFileBinary(FILE), (bytes[], uint8[], string[]));
        assertGt(calls.length, 0);
        uint256 honest;
        uint256 lies;
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory out) = address(adjudicator).staticcall(calls[i]);
            assertTrue(ok, string.concat("reverted: ", notes[i]));
            uint8 got = abi.decode(out, (uint8));
            if (expects[i] == Fraud.NONE) {
                assertEq(got, Fraud.NONE, notes[i]);
                ++honest;
            } else {
                assertTrue(got != Fraud.NONE, notes[i]);
                if (expects[i] != ANY_FRAUD) assertEq(got, expects[i], notes[i]);
                ++lies;
            }
        }
        emit log_named_uint("honest transitions the Adjudicator accepted", honest);
        emit log_named_uint("lies the Adjudicator convicted", lies);
    }
}
