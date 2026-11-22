// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQC} from "./lib/PQC.sol";
import {Policies} from "./lib/Policies.sol";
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
    Policy,
    StateOpening,
    TransitionContext,
    TxBody
} from "./Types.sol";

/// @title Adjudicator
/// @notice Stateless checks for ExitGovernor: fraud checks on batches (SPEC.md section 11), and the
/// signature checks on batch, attestation and forced transaction texts, kept here so the governor
/// stays under the contract size limit. Each fraud check returns a Fraud code, or 0 when the batch
/// holds up. Mistakes in the challenger's own data revert, so they can never count against the
/// sequencer. The caller checks that each public key is the signer's bound key.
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
        bool created;
    }

    /// @dev A transaction to run: a user transaction, or the one a forced entry carries.
    struct Exec {
        uint8 kind;
        address from;
        address to;
        uint256 amount;
        uint64 nonce;
        bytes32 ref;
        uint64 now_;
        uint256 minExit;
        uint64 delay;
        bytes32 blind;
    }

    error BadOpening();
    error BodyMismatch();
    error ProofMismatch();
    error WrongKey(address account);
    error OutOfGas();

    /// @notice Re-execute one transition at the batch's time.
    /// @param pre, post What the transition's pre- and post-state digests commit to.
    /// @param first The signer (or a deposit's recipient, or a forced transaction's signer) against the pre-state.
    /// @param second A transfer's recipient, or a guardian action's account, against the root after the first update.
    /// @param pubkey The signer's bound ML-DSA-87 key, for user transactions.
    /// @return fraud The fraud code, or 0. For WRONG_PAYOUT, payTo and payAmount are the payout the
    /// transition should have recorded; otherwise they are zero.
    function checkTransition(
        TransitionContext calldata ctx,
        Opening calldata t,
        StateOpening calldata pre,
        StateOpening calldata post,
        TxBody calldata txb,
        AccountProof calldata first,
        AccountProof calldata second,
        bytes calldata pubkey
    ) external view returns (uint8 fraud, address payTo, uint256 payAmount) {
        BatchView calldata bt = ctx.batch;
        _checkOpening(bt, t);
        if (
            Hashing.state(pre.accountsRoot, pre.supply, pre.exited) != t.preState
                || Hashing.state(post.accountsRoot, post.supply, post.exited) != t.postState
        ) revert BadOpening();

        Outcome memory o;
        if (txb.kind == Hashing.KIND_DEPOSIT || txb.kind == Hashing.KIND_FORCED) {
            bool credit = txb.to != address(0);
            bytes32 h = credit
                ? Hashing.depositTxHash(txb.inboxIndex, txb.to, txb.salt)
                : Hashing.inboxTxHash(txb.inboxIndex);
            if (h != t.txHash) revert BodyMismatch();
            if (t.index >= bt.inboxEnd - bt.inboxStart || txb.inboxIndex != bt.inboxStart + t.index) {
                return (Fraud.INVALID_TX, address(0), 0);
            }
            o = _inbox(ctx, t.blind, pre, txb, credit, first, second);
        } else if (Hashing.isUserKind(txb.kind)) {
            bytes memory text =
                Texts.userTx(ctx.rollup, txb.kind, txb.from, txb.to, txb.amount, txb.nonce, txb.ref);
            if (Hashing.userTxHash(text, txb.signature) != t.txHash) revert BodyMismatch();
            if (t.index < bt.inboxEnd - bt.inboxStart || ctx.senderKeyHash == 0) return (Fraud.INVALID_TX, address(0), 0);
            if (keccak256(pubkey) != ctx.senderKeyHash) revert WrongKey(txb.from);
            if (!PQC.verify(pubkey, txb.signature, bytes.concat(ctx.signingPrefix, text))) return (Fraud.INVALID_TX, address(0), 0);
            o = _execute(_exec(ctx, txb.kind, txb.from, txb.to, txb.amount, txb.nonce, txb.ref, t.blind), pre, first, second);
        } else {
            revert BodyMismatch();
        }

        if (o.fraud != Fraud.NONE) return (o.fraud, address(0), 0);
        // A transition that creates a leaf gives it a nonzero blind; one that creates none records 0.
        if (o.created ? t.blind == 0 : t.blind != 0) return (Fraud.WRONG_POST_STATE, address(0), 0);
        if (o.accountsRoot != post.accountsRoot || o.supply != post.supply || o.exited != post.exited) {
            return (Fraud.WRONG_POST_STATE, address(0), 0);
        }
        if (o.payTo != t.payTo || o.payAmount != t.payAmount) return (Fraud.WRONG_PAYOUT, o.payTo, o.payAmount);
        return (Fraud.NONE, address(0), 0);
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
                if (p.kind == Hashing.KIND_DEPOSIT) {
                    h = p.to == address(0)
                        ? Hashing.inboxTxHash(p.inboxIndex)
                        : Hashing.depositTxHash(p.inboxIndex, p.to, p.salt);
                } else if (p.kind == Hashing.KIND_FORCED) {
                    h = Hashing.inboxTxHash(p.inboxIndex);
                } else if (Hashing.isUserKind(p.kind)) {
                    h = Hashing.userTxHash(Texts.userTx(rollup, p.kind, p.from, p.to, p.amount, p.nonce, p.ref), p.signature);
                } else {
                    return Fraud.DATA_MISMATCH;
                }
                bytes32 post = Hashing.state(p.accountsRoot, p.supply, p.exited);
                // forge-lint: disable-next-line(unsafe-typecast)
                leaves[i] = Hashing.transitionLeaf(uint32(i), h, pre, post, p.payTo, p.payAmount, p.blind); // i < txCount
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
        bytes32 leaf = Hashing.transitionLeaf(t.index, t.txHash, t.preState, t.postState, t.payTo, t.payAmount, t.blind);
        return Hashing.transitionsRoot(leaf, t.index, t.proof, txCount);
    }

    function accountsRootOf(AccountProof calldata p) external pure returns (bytes32) {
        return Hashing.accountsRoot(p.account, _leaf(p), p.siblings);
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

    /// @notice A user transaction's signature, for a forced transaction.
    function txSigned(
        bytes calldata prefix,
        address rollup,
        uint8 kind,
        address from,
        address to,
        uint256 amount,
        uint64 nonce,
        bytes32 ref,
        bytes calldata pubkey,
        bytes calldata signature
    ) external view returns (bool) {
        return PQC.verify(pubkey, signature, bytes.concat(prefix, Texts.userTx(rollup, kind, from, to, amount, nonce, ref)));
    }

    function demandSigned(
        bytes calldata prefix,
        address rollup,
        address reader,
        uint64 batchIndex,
        bytes32 dataHash,
        bytes calldata pubkey,
        bytes calldata signature
    ) external view returns (bool) {
        return PQC.verify(pubkey, signature, bytes.concat(prefix, Texts.demand(rollup, reader, batchIndex, dataHash)));
    }

    /// @dev A deposit credits the recipient its hash names, if the opening matches the commitment,
    /// or is void and refunds the depositor. A forced transaction takes effect if it is valid now;
    /// otherwise nothing changes.
    function _inbox(
        TransitionContext calldata ctx,
        bytes32 blind,
        StateOpening calldata pre,
        TxBody calldata txb,
        bool credit,
        AccountProof calldata first,
        AccountProof calldata second
    ) internal pure returns (Outcome memory o) {
        InboxView calldata e = ctx.entry;
        o.accountsRoot = pre.accountsRoot;
        o.supply = pre.supply;
        o.exited = pre.exited;
        if (e.kind == Hashing.KIND_DEPOSIT) {
            if (!credit) {
                o.exited += e.amount;
                o.payTo = e.account;
                o.payAmount = e.amount;
                return o;
            }
            if (Hashing.commitment(txb.to, txb.salt) != e.data) {
                o.fraud = Fraud.INVALID_TX;
                return o;
            }
            _requireLeaf(first, txb.to, pre.accountsRoot);
            if (first.balance > type(uint256).max - e.amount || pre.supply > type(uint256).max - e.amount) {
                o.fraud = Fraud.INVALID_TX;
                return o;
            }
            o.created = _empty(first);
            o.accountsRoot = Hashing.accountsRoot(
                txb.to,
                Hashing.accountLeaf(
                    txb.to,
                    first.balance + e.amount,
                    first.nonce,
                    o.created ? blind : first.blind,
                    Hashing.policyHash(first.policy)
                ),
                first.siblings
            );
            o.supply += e.amount;
            return o;
        }
        if (e.kind != Hashing.KIND_FORCED || credit) {
            o.fraud = Fraud.INVALID_TX;
            return o;
        }
        Outcome memory r = _execute(_exec(ctx, e.inner, e.account, e.to, e.amount, e.nonce, e.data, blind), pre, first, second);
        if (r.fraud == Fraud.INVALID_TX) return o;
        return r;
    }

    function _exec(
        TransitionContext calldata ctx,
        uint8 kind,
        address from,
        address to,
        uint256 amount,
        uint64 nonce,
        bytes32 ref,
        bytes32 blind
    ) internal pure returns (Exec memory) {
        return Exec(kind, from, to, amount, nonce, ref, ctx.batch.time, ctx.minExit, ctx.policyDelay, blind);
    }

    /// @dev Runs a user transaction whose signature has been checked. INVALID_TX when a rule of
    /// SPEC.md section 8 fails against the pre-state.
    function _execute(
        Exec memory x,
        StateOpening calldata pre,
        AccountProof calldata first,
        AccountProof calldata second
    ) internal pure returns (Outcome memory o) {
        o.fraud = Fraud.INVALID_TX;
        o.supply = pre.supply;
        o.exited = pre.exited;
        if (!_staticOk(x)) return o;
        if (x.kind >= Hashing.KIND_FREEZE) return _guard(x, o, pre, first, second);
        _requireLeaf(first, x.from, pre.accountsRoot);
        if (x.nonce != first.nonce || first.nonce == type(uint64).max) return o;

        Policy memory p = first.policy;
        uint256 balance = first.balance;
        if (x.kind == Hashing.KIND_TRANSFER || x.kind == Hashing.KIND_EXIT) {
            if (x.amount > balance || !Policies.spend(p, x.amount, x.now_)) return o;
            balance -= x.amount;
        } else if (x.kind == Hashing.KIND_POLICY) {
            Policies.change(p, x.amount, x.to, x.now_, x.delay);
        }
        o.created = _empty(first);
        bytes32 root = Hashing.accountsRoot(
            x.from,
            Hashing.accountLeaf(x.from, balance, first.nonce + 1, o.created ? x.blind : first.blind, Hashing.policyHash(p)),
            first.siblings
        );

        if (x.kind == Hashing.KIND_TRANSFER) {
            _requireLeaf(second, x.to, root);
            if (second.balance > type(uint256).max - x.amount) return o;
            o.created = _empty(second);
            root = Hashing.accountsRoot(
                x.to,
                Hashing.accountLeaf(
                    x.to,
                    second.balance + x.amount,
                    second.nonce,
                    o.created ? x.blind : second.blind,
                    Hashing.policyHash(second.policy)
                ),
                second.siblings
            );
        } else if (x.kind == Hashing.KIND_EXIT) {
            if (pre.supply < x.amount) {
                o.fraud = Fraud.WRONG_POST_STATE;
                return o;
            }
            o.supply -= x.amount;
            o.exited += x.amount;
            o.payTo = x.to;
            o.payAmount = x.amount;
        }
        o.fraud = Fraud.NONE;
        o.accountsRoot = root;
    }

    /// @dev A guardian's freeze, unfreeze or cancel. The guarded account is updated first and the
    /// guardian second, so that, as in every transition, only the last update can create a leaf.
    function _guard(
        Exec memory x,
        Outcome memory o,
        StateOpening calldata pre,
        AccountProof calldata first,
        AccountProof calldata second
    ) internal pure returns (Outcome memory) {
        _requireLeaf(first, x.to, pre.accountsRoot);
        Policy memory q = first.policy;
        Policies.settle(q, x.now_);
        if (q.guardian != x.from) return o;
        if (x.kind == Hashing.KIND_FREEZE) q.frozen = true;
        else if (x.kind == Hashing.KIND_UNFREEZE) q.frozen = false;
        else Policies.clearPending(q);
        bytes32 root = Hashing.accountsRoot(
            x.to, Hashing.accountLeaf(x.to, first.balance, first.nonce, first.blind, Hashing.policyHash(q)), first.siblings
        );
        _requireLeaf(second, x.from, root);
        if (x.nonce != second.nonce || second.nonce == type(uint64).max) return o;
        o.created = _empty(second);
        o.accountsRoot = Hashing.accountsRoot(
            x.from,
            Hashing.accountLeaf(
                x.from, second.balance, second.nonce + 1, o.created ? x.blind : second.blind, Hashing.policyHash(second.policy)
            ),
            second.siblings
        );
        o.fraud = Fraud.NONE;
        return o;
    }

    /// @dev The rules of SPEC.md section 8 that need no state.
    function _staticOk(Exec memory x) internal pure returns (bool) {
        if (x.kind == Hashing.KIND_TRANSFER) {
            return x.from != x.to && x.to != address(0) && x.amount != 0 && x.amount % UQOR == 0;
        }
        if (x.kind == Hashing.KIND_EXIT) {
            return x.to != address(0) && x.amount >= x.minExit && x.amount % UQOR == 0 && x.ref == 0;
        }
        if (x.kind == Hashing.KIND_POLICY) return x.to != x.from && x.amount % UQOR == 0 && x.ref == 0;
        if (x.kind >= Hashing.KIND_FREEZE && x.kind <= Hashing.KIND_CANCEL) {
            return x.to != x.from && x.amount == 0 && x.ref == 0;
        }
        return false;
    }

    function _empty(AccountProof calldata p) internal pure returns (bool) {
        return p.balance == 0 && p.nonce == 0 && Hashing.policyHash(p.policy) == 0;
    }

    function _leaf(AccountProof calldata p) internal pure returns (bytes32) {
        return Hashing.accountLeaf(p.account, p.balance, p.nonce, p.blind, Hashing.policyHash(p.policy));
    }

    function _checkOpening(BatchView calldata bt, Opening calldata t) internal pure {
        if (t.index >= bt.txCount) revert BadOpening();
        bytes32 leaf = Hashing.transitionLeaf(t.index, t.txHash, t.preState, t.postState, t.payTo, t.payAmount, t.blind);
        if (Hashing.transitionsRoot(leaf, t.index, t.proof, bt.txCount) != bt.transitionsRoot) revert BadOpening();
    }

    function _requireLeaf(AccountProof calldata p, address expected, bytes32 root) internal pure {
        if (p.account != expected) revert ProofMismatch();
        if (Hashing.accountsRoot(p.account, _leaf(p), p.siblings) != root) revert ProofMismatch();
    }
}
