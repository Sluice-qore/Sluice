// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQC} from "./lib/PQC.sol";
import {Texts} from "./lib/Texts.sol";
import {Hashing} from "./lib/Hashing.sol";
import {
    AccountProof, BatchView, Fraud, Opening, PlainTransition, TransitionContext, TxBody
} from "./Types.sol";

/// @title Adjudicator
/// @notice Stateless fraud checks for ExitGovernor batches (SPEC.md section 9). Each check
/// returns a Fraud code, or 0 when the batch holds up. Mistakes in the challenger's own data
/// revert, so they can never count against the sequencer.
contract Adjudicator {
    uint256 internal constant UQOR = 1e12;

    error BadOpening();
    error BodyMismatch();
    error ProofMismatch();
    error WrongKey(address account);
    error OutOfGas();

    /// @notice Re-execute one transition.
    /// @param first Deposit: recipient against the pre root. Transfer or exit: sender against the pre root.
    /// @param second Transfer: recipient against the root after the sender's update. Unused otherwise.
    /// @param pubkey The sender's bound ML-DSA-87 key, for transfers and exits.
    function checkTransition(
        TransitionContext calldata ctx,
        Opening calldata t,
        TxBody calldata txb,
        AccountProof calldata first,
        AccountProof calldata second,
        bytes calldata pubkey
    ) external view returns (uint8) {
        BatchView calldata bt = ctx.batch;
        _checkOpening(bt, t);
        uint64 nDep = bt.depositsEnd - bt.depositsStart;

        if (txb.kind == Hashing.KIND_DEPOSIT) {
            if (Hashing.depositTxHash(txb.depositIndex, txb.to, txb.amount) != t.txHash) revert BodyMismatch();
            if (t.index >= nDep || txb.depositIndex != bt.depositsStart + t.index) return Fraud.INVALID_TX;
            if (ctx.depositTo != txb.to || ctx.depositAmount != txb.amount) return Fraud.INVALID_TX;
            _requireLeaf(first, txb.to, t.preRoot);
            if (first.balance > type(uint256).max - txb.amount) return Fraud.INVALID_TX;
            bytes32 post = Hashing.stateRoot(
                txb.to,
                Hashing.accountLeaf(txb.to, first.balance + txb.amount, first.nonce, first.exitTotal),
                first.siblings
            );
            return post == t.postRoot ? Fraud.NONE : Fraud.WRONG_POST_ROOT;
        }

        if (txb.kind != Hashing.KIND_TRANSFER && txb.kind != Hashing.KIND_EXIT) revert BodyMismatch();
        bytes memory text = txb.kind == Hashing.KIND_TRANSFER
            ? Texts.transfer(ctx.rollup, txb.from, txb.to, txb.amount, txb.nonce)
            : Texts.exit(ctx.rollup, txb.from, txb.amount, txb.nonce);
        if (Hashing.userTxHash(text, txb.signature) != t.txHash) revert BodyMismatch();

        if (t.index < nDep || txb.amount == 0 || txb.amount % UQOR != 0) return Fraud.INVALID_TX;
        if (txb.kind == Hashing.KIND_TRANSFER && (txb.to == txb.from || txb.to == address(0))) {
            return Fraud.INVALID_TX;
        }

        _requireLeaf(first, txb.from, t.preRoot);
        if (txb.nonce != first.nonce || txb.amount > first.balance || first.nonce == type(uint64).max) {
            return Fraud.INVALID_TX;
        }
        uint256 exitTotal = first.exitTotal;
        if (txb.kind == Hashing.KIND_EXIT) {
            if (exitTotal > type(uint256).max - txb.amount) return Fraud.INVALID_TX;
            exitTotal += txb.amount;
        }

        if (ctx.senderKeyHash == 0) return Fraud.INVALID_TX;
        if (keccak256(pubkey) != ctx.senderKeyHash) revert WrongKey(txb.from);
        if (!PQC.verify(pubkey, txb.signature, bytes.concat(ctx.signingPrefix, text))) return Fraud.INVALID_TX;

        bytes32 root = Hashing.stateRoot(
            txb.from,
            Hashing.accountLeaf(txb.from, first.balance - txb.amount, first.nonce + 1, exitTotal),
            first.siblings
        );
        if (txb.kind == Hashing.KIND_TRANSFER) {
            _requireLeaf(second, txb.to, root);
            if (second.balance > type(uint256).max - txb.amount) return Fraud.INVALID_TX;
            root = Hashing.stateRoot(
                txb.to,
                Hashing.accountLeaf(txb.to, second.balance + txb.amount, second.nonce, second.exitTotal),
                second.siblings
            );
        }
        return root == t.postRoot ? Fraud.NONE : Fraud.WRONG_POST_ROOT;
    }

    /// @notice Do the transitions chain from prevRoot to postRoot, with no empty leaf inside txCount?
    function checkLink(BatchView calldata bt, uint8 kind, Opening calldata x, Opening calldata y)
        external
        pure
        returns (uint8)
    {
        if (kind == Fraud.LINK_START) {
            _checkOpening(bt, x);
            if (x.index != 0) revert BadOpening();
            return x.preRoot == bt.prevRoot ? Fraud.NONE : Fraud.BAD_START;
        }
        if (kind == Fraud.LINK_END) {
            _checkOpening(bt, x);
            if (x.index != bt.txCount - 1) revert BadOpening();
            return x.postRoot == bt.postRoot ? Fraud.NONE : Fraud.BAD_END;
        }
        if (kind == Fraud.LINK_GAP) {
            _checkOpening(bt, x);
            _checkOpening(bt, y);
            if (y.index != x.index + 1) revert BadOpening();
            return y.preRoot == x.postRoot ? Fraud.NONE : Fraud.BROKEN_CHAIN;
        }
        if (kind == Fraud.LINK_EMPTY) {
            if (x.index >= bt.txCount) revert BadOpening();
            if (Hashing.transitionsRoot(bytes32(0), x.index, x.proof, bt.txCount) != bt.transitionsRoot) {
                revert BadOpening();
            }
            return Fraud.EMPTY_LEAF;
        }
        revert BadOpening();
    }

    /// @notice Does the committed plaintext rebuild the batch's transitions? The caller has
    /// already checked it against the batch's plaintextHash.
    function checkData(address rollup, BatchView calldata bt, bytes calldata plaintext) external view returns (uint8) {
        uint256 gasBefore = gasleft();
        try this.decodePlaintext(plaintext) returns (PlainTransition[] memory ts) {
            if (ts.length != bt.txCount) return Fraud.DATA_MISMATCH;
            bytes32[] memory leaves = new bytes32[](ts.length);
            for (uint256 i; i < ts.length; ++i) {
                PlainTransition memory p = ts[i];
                bytes32 h;
                if (p.kind == Hashing.KIND_DEPOSIT) {
                    h = Hashing.depositTxHash(p.depositIndex, p.to, p.amount);
                } else if (p.kind == Hashing.KIND_TRANSFER) {
                    h = Hashing.userTxHash(Texts.transfer(rollup, p.from, p.to, p.amount, p.nonce), p.signature);
                } else if (p.kind == Hashing.KIND_EXIT) {
                    h = Hashing.userTxHash(Texts.exit(rollup, p.from, p.amount, p.nonce), p.signature);
                } else {
                    return Fraud.DATA_MISMATCH;
                }
                // forge-lint: disable-next-line(unsafe-typecast)
                leaves[i] = Hashing.transitionLeaf(uint32(i), h, p.preRoot, p.postRoot); // i < txCount
            }
            return Hashing.transitionsRootOf(leaves) == bt.transitionsRoot ? Fraud.NONE : Fraud.DATA_MISMATCH;
        } catch {
            // A decode that ran out of gas says nothing about the data.
            if (gasleft() < gasBefore / 64) revert OutOfGas();
            return Fraud.DATA_MISMATCH;
        }
    }

    /// @dev External so checkData can catch a plaintext that does not decode.
    function decodePlaintext(bytes calldata plaintext) external pure returns (PlainTransition[] memory) {
        return abi.decode(plaintext, (PlainTransition[]));
    }

    function _checkOpening(BatchView calldata bt, Opening calldata t) internal pure {
        if (t.index >= bt.txCount) revert BadOpening();
        bytes32 leaf = Hashing.transitionLeaf(t.index, t.txHash, t.preRoot, t.postRoot);
        if (Hashing.transitionsRoot(leaf, t.index, t.proof, bt.txCount) != bt.transitionsRoot) revert BadOpening();
    }

    function _requireLeaf(AccountProof calldata p, address expected, bytes32 root) internal pure {
        if (p.account != expected) revert ProofMismatch();
        bytes32 leaf = Hashing.accountLeaf(p.account, p.balance, p.nonce, p.exitTotal);
        if (Hashing.stateRoot(p.account, leaf, p.siblings) != root) revert ProofMismatch();
    }
}
