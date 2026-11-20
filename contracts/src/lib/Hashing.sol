// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Account tree, state, transaction and transition hashes (SPEC.md sections 5 to 8).
library Hashing {
    uint256 internal constant SMT_DEPTH = 160;

    uint8 internal constant KIND_DEPOSIT = 1;
    uint8 internal constant KIND_TRANSFER = 2;
    uint8 internal constant KIND_EXIT = 3;
    uint8 internal constant KIND_FORCED_EXIT = 4;

    bytes32 internal constant GENESIS = keccak256(abi.encodePacked("EG.state.v2", bytes32(0), uint256(0), uint256(0)));

    error BadProofLength(uint256 expected, uint256 got);

    /// @dev The empty account hashes to 0, so the empty tree has root 0.
    function accountLeaf(address account, uint256 balance, uint64 nonce) internal pure returns (bytes32) {
        if (balance == 0 && nonce == 0) return bytes32(0);
        return keccak256(abi.encodePacked("EG.acct.v2", account, balance, nonce));
    }

    function state(bytes32 root, uint256 supply, uint256 exited) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("EG.state.v2", root, supply, exited));
    }

    function pair(bytes32 a, bytes32 b) internal pure returns (bytes32 h) {
        assembly {
            switch and(iszero(a), iszero(b))
            case 1 { h := 0 }
            default {
                mstore(0x00, a)
                mstore(0x20, b)
                h := keccak256(0x00, 0x40)
            }
        }
    }

    /// @param siblings 160 siblings, leaf level first.
    function accountsRoot(address account, bytes32 leaf, bytes32[] calldata siblings)
        internal
        pure
        returns (bytes32 node)
    {
        if (siblings.length != SMT_DEPTH) revert BadProofLength(SMT_DEPTH, siblings.length);
        node = leaf;
        uint256 key = uint160(account);
        for (uint256 l; l < SMT_DEPTH; ++l) {
            node = ((key >> l) & 1) == 0 ? pair(node, siblings[l]) : pair(siblings[l], node);
        }
    }

    function inboxTxHash(uint64 inboxIndex) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("EG.in.v2", inboxIndex));
    }

    function userTxHash(bytes memory text, bytes memory signature) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("EG.utx.v2", keccak256(text), keccak256(signature)));
    }

    function transitionLeaf(
        uint32 index,
        bytes32 txHash,
        bytes32 preState,
        bytes32 postState,
        address payTo,
        uint256 payAmount
    ) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("EG.tr.v2", index, txHash, preState, postState, payTo, payAmount));
    }

    /// @dev ceil(log2(n)); 0 for n <= 1.
    function treeDepth(uint256 n) internal pure returns (uint256 d) {
        while ((uint256(1) << d) < n) ++d;
    }

    function transitionsRoot(bytes32 leaf, uint256 index, bytes32[] calldata proof, uint256 txCount)
        internal
        pure
        returns (bytes32 node)
    {
        uint256 d = treeDepth(txCount);
        if (proof.length != d) revert BadProofLength(d, proof.length);
        node = leaf;
        for (uint256 l; l < d; ++l) {
            node = ((index >> l) & 1) == 0
                ? keccak256(abi.encodePacked(node, proof[l]))
                : keccak256(abi.encodePacked(proof[l], node));
        }
    }

    function transitionsRootOf(bytes32[] memory leaves) internal pure returns (bytes32) {
        uint256 width = uint256(1) << treeDepth(leaves.length);
        bytes32[] memory level = new bytes32[](width);
        for (uint256 i; i < leaves.length; ++i) {
            level[i] = leaves[i];
        }
        while (width > 1) {
            width >>= 1;
            for (uint256 i; i < width; ++i) {
                level[i] = keccak256(abi.encodePacked(level[2 * i], level[2 * i + 1]));
            }
        }
        return level[0];
    }
}
