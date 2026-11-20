// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice The texts users, the sequencer and watchers sign (SPEC.md sections 6, 7 and 12).
/// The caller prepends QoreChain's message-signing prefix.
library Texts {
    bytes16 private constant HEX = "0123456789abcdef";

    struct BatchFields {
        uint64 index;
        bytes32 prevRoot;
        bytes32 postRoot;
        bytes32 transitionsRoot;
        uint32 txCount;
        uint64 depositsStart;
        uint64 depositsEnd;
        bytes32 dataHash;
        bytes32 plaintextHash;
    }

    function addr(address a) internal pure returns (bytes memory out) {
        out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 v = uint160(a);
        for (uint256 i = 41; i > 1; --i) {
            out[i] = HEX[v & 0x0f];
            v >>= 4;
        }
    }

    function b32(bytes32 x) internal pure returns (bytes memory out) {
        out = new bytes(66);
        out[0] = "0";
        out[1] = "x";
        uint256 v = uint256(x);
        for (uint256 i = 65; i > 1; --i) {
            out[i] = HEX[v & 0x0f];
            v >>= 4;
        }
    }

    function dec(uint256 v) internal pure returns (bytes memory out) {
        if (v == 0) return "0";
        uint256 len;
        for (uint256 t = v; t != 0; t /= 10) ++len;
        out = new bytes(len);
        while (v != 0) {
            out[--len] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
    }

    function transfer(address rollup, address from, address to, uint256 amount, uint64 nonce)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(
            "exitgov:tx:v1\nrollup:",
            addr(rollup),
            "\nkind:transfer\nfrom:",
            addr(from),
            "\nto:",
            addr(to),
            "\namount:",
            dec(amount),
            "\nnonce:",
            dec(nonce)
        );
    }

    function exit(address rollup, address from, uint256 amount, uint64 nonce) internal pure returns (bytes memory) {
        return bytes.concat(
            "exitgov:tx:v1\nrollup:",
            addr(rollup),
            "\nkind:exit\nfrom:",
            addr(from),
            "\namount:",
            dec(amount),
            "\nnonce:",
            dec(nonce)
        );
    }

    function batch(address rollup, BatchFields memory h) internal pure returns (bytes memory) {
        bytes memory head = bytes.concat(
            "exitgov:batch:v1\nrollup:",
            addr(rollup),
            "\nindex:",
            dec(h.index),
            "\nprev:",
            b32(h.prevRoot),
            "\npost:",
            b32(h.postRoot),
            "\ntransitions:",
            b32(h.transitionsRoot)
        );
        return bytes.concat(
            head,
            "\ntxs:",
            dec(h.txCount),
            "\ndeposits:",
            dec(h.depositsStart),
            "..",
            dec(h.depositsEnd),
            "\ndata:",
            b32(h.dataHash),
            "\nplain:",
            b32(h.plaintextHash)
        );
    }

    function alarm(address rollup, address watcher, uint256 batchIndex, uint8 reason, uint64 seq)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(
            "exitgov:alarm:v1\nrollup:",
            addr(rollup),
            "\nwatcher:",
            addr(watcher),
            "\nbatch:",
            dec(batchIndex),
            "\nreason:",
            dec(reason),
            "\nseq:",
            dec(seq)
        );
    }

    function resume(address rollup, address watcher, uint64 freezeCount) internal pure returns (bytes memory) {
        return bytes.concat(
            "exitgov:resume:v1\nrollup:", addr(rollup), "\nwatcher:", addr(watcher), "\nfreeze:", dec(freezeCount)
        );
    }

    function veto(address rollup, address watcher, uint256 claimId) internal pure returns (bytes memory) {
        return bytes.concat(
            "exitgov:veto:v1\nrollup:", addr(rollup), "\nwatcher:", addr(watcher), "\nclaim:", dec(claimId)
        );
    }
}
