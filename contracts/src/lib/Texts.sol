// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {BatchHeader} from "../Types.sol";

/// @notice The texts users, the sequencer, watchers and the auditor sign (SPEC.md sections 8 to
/// 10, 14 and 16). The caller prepends QoreChain's message-signing prefix.
library Texts {
    bytes16 private constant HEX = "0123456789abcdef";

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

    /// @notice A user transaction's text (SPEC.md section 8); forced transactions carry the same.
    function userTx(address rollup, uint8 kind, address from, address to, uint256 amount, uint64 nonce, bytes32 ref)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(
            "exitgov:tx:v3\nrollup:",
            addr(rollup),
            "\nkind:",
            kindName(kind),
            "\nfrom:",
            addr(from),
            "\nto:",
            addr(to),
            "\namount:",
            dec(amount),
            "\nnonce:",
            dec(nonce),
            "\nref:",
            b32(ref)
        );
    }

    function kindName(uint8 kind) internal pure returns (bytes memory) {
        if (kind == 2) return "transfer";
        if (kind == 3) return "exit";
        if (kind == 5) return "policy";
        if (kind == 6) return "freeze";
        if (kind == 7) return "unfreeze";
        if (kind == 8) return "cancel";
        return "unknown";
    }

    function promiseText(
        address rollup,
        address sequencer,
        bytes32 txHash,
        address to,
        uint256 amount,
        uint64 batchIndex,
        uint64 by
    ) internal pure returns (bytes memory) {
        return bytes.concat(
            "exitgov:promise:v2\nrollup:",
            addr(rollup),
            "\nsequencer:",
            addr(sequencer),
            "\ntx:",
            b32(txHash),
            "\nto:",
            addr(to),
            "\namount:",
            dec(amount),
            "\nbatch:",
            dec(batchIndex),
            "\nby:",
            dec(by)
        );
    }

    function batch(address rollup, BatchHeader memory h) internal pure returns (bytes memory) {
        bytes memory head = bytes.concat(
            "exitgov:batch:v3\nrollup:",
            addr(rollup),
            "\nindex:",
            dec(h.index),
            "\nprev:",
            b32(h.prevState),
            "\naccounts:",
            b32(h.accountsRoot),
            "\nsupply:",
            dec(h.supply),
            "\nexited:",
            dec(h.exited)
        );
        return bytes.concat(
            head,
            "\ntransitions:",
            b32(h.transitionsRoot),
            "\ntxs:",
            dec(h.txCount),
            "\ninbox:",
            dec(h.inboxStart),
            "..",
            dec(h.inboxEnd),
            "\ntime:",
            dec(h.time),
            "\ndata:",
            b32(h.dataHash),
            "\nplain:",
            b32(h.plaintextHash)
        );
    }

    function attest(address rollup, address signer, uint256 batchIndex, bytes32 postState, bytes32 dataHash)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(
            "exitgov:attest:v1\nrollup:",
            addr(rollup),
            "\nsigner:",
            addr(signer),
            "\nbatch:",
            dec(batchIndex),
            "\nstate:",
            b32(postState),
            "\ndata:",
            b32(dataHash)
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

    function takeover(address rollup, address operator, uint64 era) internal pure returns (bytes memory) {
        return bytes.concat("exitgov:takeover:v1\nrollup:", addr(rollup), "\noperator:", addr(operator), "\nera:", dec(era));
    }

    function demand(address rollup, address reader, uint64 batchIndex, bytes32 dataHash) internal pure returns (bytes memory) {
        return bytes.concat(
            "exitgov:demand:v1\nrollup:", addr(rollup), "\nreader:", addr(reader), "\nbatch:", dec(batchIndex), "\ndata:", b32(dataHash)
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
