// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQC} from "./lib/PQC.sol";
import {Texts} from "./lib/Texts.sol";
import {Hashing} from "./lib/Hashing.sol";
import {
    AccountProof,
    BatchHeader,
    BatchView,
    Fraud,
    InboxView,
    Opening,
    PlainTransition,
    StateOpening,
    TransitionContext,
    TxBody
} from "./Types.sol";

/// @title Adjudicator
/// @notice Stateless checks for ExitGovernor: fraud checks on batches (SPEC.md section 10), and the
/// signature checks on batch, attestation and exit texts, kept here so the governor stays under
/// the contract size limit. Each fraud check returns a Fraud code, or 0 when the batch holds up.
/// Mistakes in the challenger's own data revert, so they can never count against the sequencer.
/// The caller checks that each public key is the signer's bound key.
contract Adjudicator {
    uint256 internal constant UQOR = 1e12;

    /// @dev The state and payout a transition must produce, or the fraud that rules it out.
    struct Outcome {
        uint8 fraud;
        bytes32 accountsRoot;
        uint256 supply;
        uint256 exited;
        address payTo;
        uint256 payAmount;
    }

    error BadOpening();
    error BodyMismatch();
    error ProofMismatch();
    error WrongKey(address account);
    error OutOfGas();

    /// @notice Re-execute one transition.
    /// @param pre, post What the transition's pre- and post-state digests commit to.
    /// @param first Deposit or forced exit: the inbox entry's account against the pre-state.
    /// Transfer or exit: the sender against the pre-state.
    /// @param second Transfer: the recipient against the root after the sender's update. Unused otherwise.
    /// @param pubkey The sender's bound ML-DSA-87 key, for transfers and exits.
    function checkTransition(
        TransitionContext calldata ctx,
        Opening calldata t,
        StateOpening calldata pre,
        StateOpening calldata post,
        TxBody calldata txb,
        AccountProof calldata first,
        AccountProof calldata second,
        bytes calldata pubkey
    ) external view returns (uint8) {
        BatchView calldata bt = ctx.batch;
        _checkOpening(bt, t);
        if (
            Hashing.state(pre.accountsRoot, pre.supply, pre.exited) != t.preState
                || Hashing.state(post.accountsRoot, post.supply, post.exited) != t.postState
        ) revert BadOpening();

        Outcome memory o;
        if (txb.kind == Hashing.KIND_DEPOSIT || txb.kind == Hashing.KIND_FORCED_EXIT) {
            if (Hashing.inboxTxHash(txb.inboxIndex) != t.txHash) revert BodyMismatch();
            if (t.index >= bt.inboxEnd - bt.inboxStart || txb.inboxIndex != bt.inboxStart + t.index) {
                return Fraud.INVALID_TX;
            }
            o = _inbox(ctx.entry, pre, first);
        } else if (txb.kind == Hashing.KIND_TRANSFER || txb.kind == Hashing.KIND_EXIT) {
            o = _user(ctx, t, pre, txb, first, second, pubkey);
        } else {
            revert BodyMismatch();
        }

        if (o.fraud != Fraud.NONE) return o.fraud;
        if (o.accountsRoot != post.accountsRoot || o.supply != post.supply || o.exited != post.exited) {
            return Fraud.WRONG_POST_STATE;
        }
        if (o.payTo != t.payTo || o.payAmount != t.payAmount) return Fraud.WRONG_PAYOUT;
        return Fraud.NONE;
    }

    /// @notice Do the transitions chain from prevState to postState, with no empty leaf inside txCount?
    function checkLink(BatchView calldata bt, uint8 kind, Opening calldata x, Opening calldata y)
        external
        pure
        returns (uint8)
    {
        if (kind == Fraud.LINK_START) {
            _checkOpening(bt, x);
            if (x.index != 0) revert BadOpening();
            return x.preState == bt.prevState ? Fraud.NONE : Fraud.BAD_START;
        }
        if (kind == Fraud.LINK_END) {
            _checkOpening(bt, x);
            if (x.index != bt.txCount - 1) revert BadOpening();
            return x.postState == bt.postState ? Fraud.NONE : Fraud.BAD_END;
        }
        if (kind == Fraud.LINK_GAP) {
            _checkOpening(bt, x);
            _checkOpening(bt, y);
            if (y.index != x.index + 1) revert BadOpening();
            return y.preState == x.postState ? Fraud.NONE : Fraud.BROKEN_CHAIN;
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
            bytes32 pre = bt.prevState;
            for (uint256 i; i < ts.length; ++i) {
                PlainTransition memory p = ts[i];
                bytes32 h;
                if (p.kind == Hashing.KIND_DEPOSIT || p.kind == Hashing.KIND_FORCED_EXIT) {
                    h = Hashing.inboxTxHash(p.inboxIndex);
                } else if (p.kind == Hashing.KIND_TRANSFER) {
                    h = Hashing.userTxHash(Texts.transfer(rollup, p.from, p.to, p.amount, p.nonce), p.signature);
                } else if (p.kind == Hashing.KIND_EXIT) {
                    h = Hashing.userTxHash(Texts.exit(rollup, p.from, p.to, p.amount, p.nonce), p.signature);
                } else {
                    return Fraud.DATA_MISMATCH;
                }
                bytes32 post = Hashing.state(p.accountsRoot, p.supply, p.exited);
                // forge-lint: disable-next-line(unsafe-typecast)
                leaves[i] = Hashing.transitionLeaf(uint32(i), h, pre, post, p.payTo, p.payAmount); // i < txCount
                pre = post;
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

    /// @notice The transitions root an opening proves, or 0 when the opening is out of range.
    function openingRoot(Opening calldata t, uint32 txCount) external pure returns (bytes32) {
        if (t.index >= txCount) return bytes32(0);
        bytes32 leaf = Hashing.transitionLeaf(t.index, t.txHash, t.preState, t.postState, t.payTo, t.payAmount);
        return Hashing.transitionsRoot(leaf, t.index, t.proof, txCount);
    }

    function accountsRootOf(address account, uint256 balance, uint64 nonce, bytes32[] calldata siblings)
        external
        pure
        returns (bytes32)
    {
        return Hashing.accountsRoot(account, Hashing.accountLeaf(account, balance, nonce), siblings);
    }

    function batchSigned(
        bytes calldata prefix,
        address rollup,
        BatchHeader calldata h,
        bytes calldata pubkey,
        bytes calldata signature
    ) external view returns (bool) {
        return PQC.verify(pubkey, signature, bytes.concat(prefix, Texts.batch(rollup, h)));
    }

    function exitSigned(
        bytes calldata prefix,
        address rollup,
        address from,
        address to,
        uint256 amount,
        uint64 nonce,
        bytes calldata pubkey,
        bytes calldata signature
    ) external view returns (bool) {
        return PQC.verify(pubkey, signature, bytes.concat(prefix, Texts.exit(rollup, from, to, amount, nonce)));
    }

    function attestSigned(
        bytes calldata prefix,
        address rollup,
        address signer,
        uint256 batchIndex,
        bytes32 postState,
        bytes32 dataHash,
        bytes calldata pubkey,
        bytes calldata signature
    ) external view returns (bool) {
        bytes memory text = Texts.attest(rollup, signer, batchIndex, postState, dataHash);
        return PQC.verify(pubkey, signature, bytes.concat(prefix, text));
    }

    /// @dev A deposit always credits its account. A forced exit takes effect only when its nonce
    /// and the balance allow; otherwise nothing changes.
    function _inbox(InboxView calldata e, StateOpening calldata pre, AccountProof calldata first)
        internal
        pure
        returns (Outcome memory o)
    {
        _requireLeaf(first, e.account, pre.accountsRoot);
        o.supply = pre.supply;
        o.exited = pre.exited;
        if (e.kind == Hashing.KIND_DEPOSIT) {
            if (first.balance > type(uint256).max - e.amount || pre.supply > type(uint256).max - e.amount) {
                o.fraud = Fraud.INVALID_TX;
                return o;
            }
            o.accountsRoot = Hashing.accountsRoot(
                e.account, Hashing.accountLeaf(e.account, first.balance + e.amount, first.nonce), first.siblings
            );
            o.supply += e.amount;
            return o;
        }
        if (e.kind != Hashing.KIND_FORCED_EXIT) revert BodyMismatch();
        if (e.nonce != first.nonce || e.amount > first.balance || first.nonce == type(uint64).max) {
            o.accountsRoot = pre.accountsRoot;
            return o;
        }
        if (pre.supply < e.amount) {
            o.fraud = Fraud.WRONG_POST_STATE;
            return o;
        }
        o.accountsRoot = Hashing.accountsRoot(
            e.account, Hashing.accountLeaf(e.account, first.balance - e.amount, first.nonce + 1), first.siblings
        );
        o.supply -= e.amount;
        o.exited += e.amount;
        o.payTo = e.to;
        o.payAmount = e.amount;
    }

    function _user(
        TransitionContext calldata ctx,
        Opening calldata t,
        StateOpening calldata pre,
        TxBody calldata txb,
        AccountProof calldata first,
        AccountProof calldata second,
        bytes calldata pubkey
    ) internal view returns (Outcome memory o) {
        bool isTransfer = txb.kind == Hashing.KIND_TRANSFER;
        bytes memory text = isTransfer
            ? Texts.transfer(ctx.rollup, txb.from, txb.to, txb.amount, txb.nonce)
            : Texts.exit(ctx.rollup, txb.from, txb.to, txb.amount, txb.nonce);
        if (Hashing.userTxHash(text, txb.signature) != t.txHash) revert BodyMismatch();

        o.fraud = Fraud.INVALID_TX;
        if (t.index < ctx.batch.inboxEnd - ctx.batch.inboxStart || txb.amount % UQOR != 0 || txb.to == address(0)) {
            return o;
        }
        if (isTransfer ? (txb.amount == 0 || txb.to == txb.from) : txb.amount < ctx.minExit) return o;

        _requireLeaf(first, txb.from, pre.accountsRoot);
        if (txb.nonce != first.nonce || txb.amount > first.balance || first.nonce == type(uint64).max) return o;
        if (ctx.senderKeyHash == 0) return o;
        if (keccak256(pubkey) != ctx.senderKeyHash) revert WrongKey(txb.from);
        if (!PQC.verify(pubkey, txb.signature, bytes.concat(ctx.signingPrefix, text))) return o;
        o.fraud = Fraud.NONE;

        bytes32 root = Hashing.accountsRoot(
            txb.from, Hashing.accountLeaf(txb.from, first.balance - txb.amount, first.nonce + 1), first.siblings
        );
        o.supply = pre.supply;
        o.exited = pre.exited;
        if (isTransfer) {
            _requireLeaf(second, txb.to, root);
            if (second.balance > type(uint256).max - txb.amount) {
                o.fraud = Fraud.INVALID_TX;
                return o;
            }
            o.accountsRoot = Hashing.accountsRoot(
                txb.to, Hashing.accountLeaf(txb.to, second.balance + txb.amount, second.nonce), second.siblings
            );
            return o;
        }
        if (pre.supply < txb.amount) {
            o.fraud = Fraud.WRONG_POST_STATE;
            return o;
        }
        o.accountsRoot = root;
        o.supply -= txb.amount;
        o.exited += txb.amount;
        o.payTo = txb.to;
        o.payAmount = txb.amount;
    }

    function _checkOpening(BatchView calldata bt, Opening calldata t) internal pure {
        if (t.index >= bt.txCount) revert BadOpening();
        bytes32 leaf = Hashing.transitionLeaf(t.index, t.txHash, t.preState, t.postState, t.payTo, t.payAmount);
        if (Hashing.transitionsRoot(leaf, t.index, t.proof, bt.txCount) != bt.transitionsRoot) revert BadOpening();
    }

    function _requireLeaf(AccountProof calldata p, address expected, bytes32 root) internal pure {
        if (p.account != expected) revert ProofMismatch();
        bytes32 leaf = Hashing.accountLeaf(p.account, p.balance, p.nonce);
        if (Hashing.accountsRoot(p.account, leaf, p.siblings) != root) revert ProofMismatch();
    }
}
