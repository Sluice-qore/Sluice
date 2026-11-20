// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ExitGovernor} from "../src/ExitGovernor.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {Texts} from "../src/lib/Texts.sol";

/// Rebuilds every value in vectors/core-v1.json (written by packages/core) with the Solidity
/// libraries. Regenerate with `pnpm vectors`.
contract VectorsTest is Test {
    string json;
    address rollup;
    address alice;
    address bob;
    address carol;

    function setUp() public {
        json = vm.readFile("../vectors/core-v1.json");
        rollup = vm.parseJsonAddress(json, ".rollup");
        alice = vm.parseJsonAddress(json, ".alice");
        bob = vm.parseJsonAddress(json, ".bob");
        carol = vm.parseJsonAddress(json, ".carol");
    }

    function stateRoot(address a, bytes32 leaf, bytes32[] calldata siblings) external pure returns (bytes32) {
        return Hashing.stateRoot(a, leaf, siblings);
    }

    function transitionsRoot(bytes32 leaf, uint256 index, bytes32[] calldata proof, uint256 n)
        external
        pure
        returns (bytes32)
    {
        return Hashing.transitionsRoot(leaf, index, proof, n);
    }

    function decode(bytes calldata data) external pure returns (ExitGovernor.PlainTransition[] memory) {
        return abi.decode(data, (ExitGovernor.PlainTransition[]));
    }

    function test_texts() public view {
        assertEq(
            string(Texts.transfer(rollup, alice, bob, 1.5 ether, 7)), vm.parseJsonString(json, ".texts.transfer")
        );
        assertEq(string(Texts.exit(rollup, alice, 2 ether, 8)), vm.parseJsonString(json, ".texts.exit"));
        assertEq(string(Texts.alarm(rollup, alice, 12, 2, 9)), vm.parseJsonString(json, ".texts.alarm"));
        assertEq(string(Texts.resume(rollup, bob, 3)), vm.parseJsonString(json, ".texts.resume"));
        assertEq(string(Texts.veto(rollup, carol, 17)), vm.parseJsonString(json, ".texts.veto"));

        Texts.BatchFields memory h = Texts.BatchFields({
            index: uint64(vm.parseJsonUint(json, ".header.index")),
            prevRoot: vm.parseJsonBytes32(json, ".header.prevRoot"),
            postRoot: vm.parseJsonBytes32(json, ".header.postRoot"),
            transitionsRoot: vm.parseJsonBytes32(json, ".header.transitionsRoot"),
            txCount: uint32(vm.parseJsonUint(json, ".header.txCount")),
            depositsStart: uint64(vm.parseJsonUint(json, ".header.depositsStart")),
            depositsEnd: uint64(vm.parseJsonUint(json, ".header.depositsEnd")),
            dataHash: vm.parseJsonBytes32(json, ".header.dataHash"),
            plaintextHash: vm.parseJsonBytes32(json, ".header.plaintextHash")
        });
        assertEq(string(Texts.batch(rollup, h)), vm.parseJsonString(json, ".texts.batch"));
    }

    function test_hashes() public view {
        bytes memory sig = vm.parseJsonBytes(json, ".signature");
        assertEq(Hashing.depositTxHash(4, alice, 1 ether), vm.parseJsonBytes32(json, ".hashes.depositTx"));
        assertEq(
            Hashing.userTxHash(bytes(vm.parseJsonString(json, ".texts.transfer")), sig),
            vm.parseJsonBytes32(json, ".hashes.userTx")
        );
        assertEq(Hashing.accountLeaf(alice, 1 ether, 3, 0), vm.parseJsonBytes32(json, ".hashes.accountLeafAlice"));
        assertEq(vm.parseJsonBytes32(json, ".hashes.emptyLeaf"), bytes32(0));
    }

    function test_stateTree() public view {
        bytes32 leaf = Hashing.accountLeaf(
            bob,
            vm.parseJsonUint(json, ".smt.bob.balance"),
            uint64(vm.parseJsonUint(json, ".smt.bob.nonce")),
            vm.parseJsonUint(json, ".smt.bob.exitTotal")
        );
        bytes32[] memory siblings = vm.parseJsonBytes32Array(json, ".smt.bobSiblings");
        assertEq(this.stateRoot(bob, leaf, siblings), vm.parseJsonBytes32(json, ".smt.root"));
    }

    function test_transitionTree() public view {
        bytes32[] memory leaves = vm.parseJsonBytes32Array(json, ".transitions.leaves");
        bytes32 root = vm.parseJsonBytes32(json, ".transitions.root");
        assertEq(Hashing.transitionsRootOf(leaves), root);
        uint256 index = vm.parseJsonUint(json, ".transitions.index");
        bytes32[] memory proof = vm.parseJsonBytes32Array(json, ".transitions.proof");
        assertEq(this.transitionsRoot(leaves[index], index, proof, leaves.length), root);
    }

    function test_plaintext() public view {
        bytes32 salt = vm.parseJsonBytes32(json, ".plaintext.salt");
        bytes memory data = vm.parseJsonBytes(json, ".plaintext.data");
        assertEq(keccak256(abi.encodePacked("EG.plain.v1", salt, data)), vm.parseJsonBytes32(json, ".plaintext.hash"));

        ExitGovernor.PlainTransition[] memory p = this.decode(data);
        assertEq(p.length, 3);
        assertEq(p[0].kind, Hashing.KIND_DEPOSIT);
        assertEq(p[0].to, alice);
        assertEq(p[0].depositIndex, 4);
        assertEq(p[1].kind, Hashing.KIND_TRANSFER);
        assertEq(p[1].signature.length, 4627);
        assertEq(p[2].kind, Hashing.KIND_EXIT);
        assertEq(p[2].from, bob);
    }
}
