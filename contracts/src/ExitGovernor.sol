// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQC} from "./lib/PQC.sol";
import {Texts} from "./lib/Texts.sol";
import {Hashing} from "./lib/Hashing.sol";

/// @title Exit Governor
/// @notice A payments rollup bridge that cannot be drained faster than its watchers can react.
/// Batches need the sequencer's ML-DSA-87 signature, anyone can prove a wrong batch during the
/// challenge window, exits are paid first come first served from a budget sized to the escrow,
/// and watchers freeze payouts with ML-DSA-87-signed alarms. No admin key. See SPEC.md.
contract ExitGovernor {
    struct Config {
        string chainId;
        address sequencer;
        address[] watchers;
        uint8 resumeQuorum;
        uint64 challengePeriod;
        uint64 revealWindow;
        uint64 freezeDuration;
        uint16 burstBps;
        uint16 refillBpsPerHour;
        uint256 minBond;
        uint256 minDeposit;
        uint32 maxTxsPerBatch;
    }

    struct BatchHeader {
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

    struct Batch {
        bytes32 prevRoot;
        bytes32 postRoot;
        bytes32 transitionsRoot;
        bytes32 dataHash;
        bytes32 plaintextHash;
        uint64 depositsStart;
        uint64 depositsEnd;
        uint32 txCount;
        uint64 submittedAt;
        uint64 revealDeadline;
        bool revealed;
    }

    struct Opening {
        uint32 index;
        bytes32 txHash;
        bytes32 preRoot;
        bytes32 postRoot;
        bytes32[] proof;
    }

    /// @dev Deposits leave from, nonce and signature empty; transfers and exits leave depositIndex 0.
    struct TxBody {
        uint8 kind;
        address from;
        address to;
        uint256 amount;
        uint64 nonce;
        uint64 depositIndex;
        bytes signature;
    }

    struct AccountProof {
        address account;
        uint256 balance;
        uint64 nonce;
        uint256 exitTotal;
        bytes32[] siblings;
    }

    struct PlainTransition {
        uint8 kind;
        address from;
        address to;
        uint256 amount;
        uint64 nonce;
        uint64 depositIndex;
        bytes signature;
        bytes32 preRoot;
        bytes32 postRoot;
    }

    struct Deposit {
        address to;
        uint256 amount;
    }

    struct Claim {
        address account;
        uint64 batchIndex;
        bool vetoed;
        uint256 amount;
        uint256 paid;
    }

    uint256 public constant UQOR = 1e12;
    uint64 private constant NONE = type(uint64).max;

    uint8 public constant REASON_INVARIANT = 1;
    uint8 public constant REASON_DATA_UNAVAILABLE = 2;
    uint8 public constant REASON_MANUAL = 3;

    uint8 public constant LINK_START = 1;
    uint8 public constant LINK_END = 2;
    uint8 public constant LINK_GAP = 3;
    uint8 public constant LINK_EMPTY = 4;

    uint8 public constant FRAUD_INVALID_TX = 1;
    uint8 public constant FRAUD_WRONG_POST_ROOT = 2;
    uint8 public constant FRAUD_BAD_START = 3;
    uint8 public constant FRAUD_BAD_END = 4;
    uint8 public constant FRAUD_BROKEN_CHAIN = 5;
    uint8 public constant FRAUD_EMPTY_LEAF = 6;
    uint8 public constant FRAUD_DATA_MISMATCH = 7;
    uint8 public constant FRAUD_UNREVEALED = 8;

    address public immutable sequencer;
    uint8 public immutable resumeQuorum;
    uint64 public immutable challengePeriod;
    uint64 public immutable revealWindow;
    uint64 public immutable freezeDuration;
    uint16 public immutable burstBps;
    uint16 public immutable refillBpsPerHour;
    uint256 public immutable minBond;
    uint256 public immutable minDeposit;
    uint32 public immutable maxTxsPerBatch;

    /// @notice "qorechain-msg-v1|<chain id>|", prepended to every signed text.
    bytes public signingPrefix;
    address[] public watchers;
    mapping(address => bool) public isWatcher;

    /// @notice keccak256 of the account's ML-DSA-87 key, snapshotted once and never changed.
    mapping(address => bytes32) public keyHash;

    Deposit[] public depositQueue;
    mapping(uint256 => Batch) internal batches;
    uint64 public batchCount;
    /// @notice Lowest batch with an unanswered reveal; it and every later batch cannot finalize.
    uint64 public blockedFrom = NONE;

    uint256 public bond;
    /// @notice Deposits minus payouts, plus the slashed half that is not paid to challengers.
    uint256 public escrow;

    Claim[] public claims;
    uint256 public queueHead;
    mapping(address => uint256) public claimedTotal;
    mapping(address => uint256) public owed;

    uint256 public tokens;
    uint64 public lastRefill;

    uint64 public frozenUntil;
    uint64 public freezeCount;
    mapping(address => uint64) public alarmSeq;

    uint256 private locked = 1;

    event KeyBound(address indexed account, bytes32 keyHash);
    event DepositQueued(uint64 indexed index, address indexed account, uint256 amount);
    event BondPosted(address indexed from, uint256 amount, uint256 bond);
    event BatchSubmitted(
        uint64 indexed index,
        bytes32 prevRoot,
        bytes32 postRoot,
        bytes32 transitionsRoot,
        uint32 txCount,
        uint64 depositsStart,
        uint64 depositsEnd,
        bytes32 dataHash,
        bytes32 plaintextHash
    );
    event BatchRejected(uint64 indexed index, address indexed challenger, uint8 reason, uint256 slashed);
    event RevealDemanded(uint64 indexed index, uint64 deadline);
    event PlaintextRevealed(uint64 indexed index, bytes32 salt);
    event ExitQueued(uint256 indexed claimId, address indexed account, uint256 amount, uint64 batchIndex);
    event ExitPaid(uint256 indexed claimId, address indexed account, uint256 amount, uint256 remaining, bool credited);
    event AlarmRaised(
        address indexed watcher, uint64 seq, uint64 batchIndex, uint8 reason, uint64 frozenUntil, uint64 freezeCount
    );
    event Resumed(uint64 freezeCount);
    event ClaimVetoed(uint256 indexed claimId, uint256 dropped);
    event OwedWithdrawn(address indexed account, uint256 amount);

    error BadConfig();
    error BadAmount();
    error Reentrancy();
    error BondTooLow(uint256 bond, uint256 minBond);
    error BadHeader();
    error BadSignature();
    error KeyNotBound(address account);
    error WrongKey(address account);
    error NoSuchBatch(uint64 index);
    error BatchIsFinal(uint64 index);
    error NotFinal(uint64 index);
    error BadOpening();
    error BodyMismatch();
    error ProofMismatch();
    error NoFraud();
    error PlaintextMismatch();
    error NoRevealPending(uint64 index);
    error OutOfGas();
    error NothingToClaim();
    error PayoutsFrozen(uint64 until);
    error NotFrozen();
    error NotWatcher(address account);
    error BadReason();
    error BadSequence(uint64 expected);
    error BadQuorum();
    error NoSuchClaim(uint256 id);
    error TransferFailed();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(Config memory c) payable {
        bytes memory id = bytes(c.chainId);
        if (id.length == 0 || id.length > 64) revert BadConfig();
        for (uint256 i; i < id.length; ++i) {
            bytes1 ch = id[i];
            if (
                !((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch == "."
                        || ch == "_" || ch == "-")
            ) revert BadConfig();
        }
        if (c.watchers.length == 0 || c.watchers.length > 16) revert BadConfig();
        if (c.resumeQuorum == 0 || c.resumeQuorum > c.watchers.length) revert BadConfig();
        if (c.challengePeriod == 0 || c.revealWindow == 0 || c.freezeDuration == 0) revert BadConfig();
        if (c.burstBps == 0 || c.burstBps > 10_000 || c.refillBpsPerHour == 0 || c.refillBpsPerHour > 10_000) {
            revert BadConfig();
        }
        if (c.maxTxsPerBatch == 0 || c.maxTxsPerBatch > 1024) revert BadConfig();
        if (c.minDeposit == 0 || c.minDeposit % UQOR != 0 || c.minBond == 0) revert BadConfig();

        signingPrefix = bytes.concat("qorechain-msg-v1|", id, "|");
        sequencer = c.sequencer;
        resumeQuorum = c.resumeQuorum;
        challengePeriod = c.challengePeriod;
        revealWindow = c.revealWindow;
        freezeDuration = c.freezeDuration;
        burstBps = c.burstBps;
        refillBpsPerHour = c.refillBpsPerHour;
        minBond = c.minBond;
        minDeposit = c.minDeposit;
        maxTxsPerBatch = c.maxTxsPerBatch;

        _bindIfNeeded(c.sequencer);
        for (uint256 i; i < c.watchers.length; ++i) {
            address w = c.watchers[i];
            if (w == address(0) || isWatcher[w]) revert BadConfig();
            isWatcher[w] = true;
            watchers.push(w);
            _bindIfNeeded(w);
        }
        lastRefill = uint64(block.timestamp);
        if (msg.value > 0) {
            bond = msg.value;
            emit BondPosted(msg.sender, msg.value, msg.value);
        }
    }

    function bindKey(address account) external {
        _bindIfNeeded(account);
    }

    function postBond() external payable {
        if (msg.value == 0) revert BadAmount();
        bond += msg.value;
        emit BondPosted(msg.sender, msg.value, bond);
    }

    function deposit() external payable nonReentrant {
        if (msg.value < minDeposit || msg.value % UQOR != 0) revert BadAmount();
        _bindIfNeeded(msg.sender);
        uint64 index = uint64(depositQueue.length);
        depositQueue.push(Deposit(msg.sender, msg.value));
        escrow += msg.value;
        emit DepositQueued(index, msg.sender, msg.value);
    }

    /// @notice Anyone may relay a batch; the sequencer's signature is what authorizes it.
    function submitBatch(
        BatchHeader calldata h,
        bytes calldata pubkey,
        bytes calldata signature,
        bytes calldata sealedPayload
    ) external {
        if (bond < minBond) revert BondTooLow(bond, minBond);
        if (
            h.index != batchCount || h.prevRoot != headRoot() || h.txCount == 0 || h.txCount > maxTxsPerBatch
                || h.depositsStart != headDepositsEnd() || h.depositsEnd < h.depositsStart
                || h.depositsEnd > depositQueue.length || h.depositsEnd - h.depositsStart > h.txCount
                || keccak256(sealedPayload) != h.dataHash
        ) revert BadHeader();

        Texts.BatchFields memory f = Texts.BatchFields(
            h.index,
            h.prevRoot,
            h.postRoot,
            h.transitionsRoot,
            h.txCount,
            h.depositsStart,
            h.depositsEnd,
            h.dataHash,
            h.plaintextHash
        );
        _requireSigned(sequencer, pubkey, signature, Texts.batch(address(this), f));

        batches[h.index] = Batch({
            prevRoot: h.prevRoot,
            postRoot: h.postRoot,
            transitionsRoot: h.transitionsRoot,
            dataHash: h.dataHash,
            plaintextHash: h.plaintextHash,
            depositsStart: h.depositsStart,
            depositsEnd: h.depositsEnd,
            txCount: h.txCount,
            submittedAt: uint64(block.timestamp),
            revealDeadline: 0,
            revealed: false
        });
        batchCount = h.index + 1;
        emit BatchSubmitted(
            h.index,
            h.prevRoot,
            h.postRoot,
            h.transitionsRoot,
            h.txCount,
            h.depositsStart,
            h.depositsEnd,
            h.dataHash,
            h.plaintextHash
        );
    }

    /// @notice Re-execute one transition. Rejects the batch if the transaction breaks a rule or
    /// the post root is wrong; reverts if the challenger's own data does not check out.
    /// @param first Deposit: recipient against the pre root. Transfer or exit: sender against the pre root.
    /// @param second Transfer: recipient against the root after the sender's update. Unused otherwise.
    /// @param pubkey The sender's bound ML-DSA-87 key, for transfers and exits.
    function challengeTransition(
        uint64 b,
        Opening calldata t,
        TxBody calldata txb,
        AccountProof calldata first,
        AccountProof calldata second,
        bytes calldata pubkey
    ) external nonReentrant {
        Batch storage bt = _challengeable(b);
        _checkOpening(bt, t);
        uint64 nDep = bt.depositsEnd - bt.depositsStart;

        if (txb.kind == Hashing.KIND_DEPOSIT) {
            if (Hashing.depositTxHash(txb.depositIndex, txb.to, txb.amount) != t.txHash) revert BodyMismatch();
            if (t.index >= nDep || txb.depositIndex != bt.depositsStart + t.index) {
                return _reject(b, FRAUD_INVALID_TX);
            }
            Deposit storage d = depositQueue[txb.depositIndex];
            if (d.to != txb.to || d.amount != txb.amount) return _reject(b, FRAUD_INVALID_TX);
            _requireLeaf(first, txb.to, t.preRoot);
            if (first.balance > type(uint256).max - txb.amount) return _reject(b, FRAUD_INVALID_TX);
            bytes32 post = Hashing.stateRoot(
                txb.to,
                Hashing.accountLeaf(txb.to, first.balance + txb.amount, first.nonce, first.exitTotal),
                first.siblings
            );
            if (post != t.postRoot) return _reject(b, FRAUD_WRONG_POST_ROOT);
            revert NoFraud();
        }

        if (txb.kind != Hashing.KIND_TRANSFER && txb.kind != Hashing.KIND_EXIT) revert BodyMismatch();
        bytes memory text = txb.kind == Hashing.KIND_TRANSFER
            ? Texts.transfer(address(this), txb.from, txb.to, txb.amount, txb.nonce)
            : Texts.exit(address(this), txb.from, txb.amount, txb.nonce);
        if (Hashing.userTxHash(text, txb.signature) != t.txHash) revert BodyMismatch();

        if (t.index < nDep || txb.amount == 0 || txb.amount % UQOR != 0) return _reject(b, FRAUD_INVALID_TX);
        if (txb.kind == Hashing.KIND_TRANSFER && (txb.to == txb.from || txb.to == address(0))) {
            return _reject(b, FRAUD_INVALID_TX);
        }

        _requireLeaf(first, txb.from, t.preRoot);
        if (txb.nonce != first.nonce || txb.amount > first.balance || first.nonce == type(uint64).max) {
            return _reject(b, FRAUD_INVALID_TX);
        }
        uint256 exitTotal = first.exitTotal;
        if (txb.kind == Hashing.KIND_EXIT) {
            if (exitTotal > type(uint256).max - txb.amount) return _reject(b, FRAUD_INVALID_TX);
            exitTotal += txb.amount;
        }

        bytes32 kh = keyHash[txb.from];
        if (kh == 0) return _reject(b, FRAUD_INVALID_TX);
        if (keccak256(pubkey) != kh) revert WrongKey(txb.from);
        if (!PQC.verify(pubkey, txb.signature, bytes.concat(signingPrefix, text))) {
            return _reject(b, FRAUD_INVALID_TX);
        }

        bytes32 root = Hashing.stateRoot(
            txb.from,
            Hashing.accountLeaf(txb.from, first.balance - txb.amount, first.nonce + 1, exitTotal),
            first.siblings
        );
        if (txb.kind == Hashing.KIND_TRANSFER) {
            _requireLeaf(second, txb.to, root);
            if (second.balance > type(uint256).max - txb.amount) return _reject(b, FRAUD_INVALID_TX);
            root = Hashing.stateRoot(
                txb.to,
                Hashing.accountLeaf(txb.to, second.balance + txb.amount, second.nonce, second.exitTotal),
                second.siblings
            );
        }
        if (root != t.postRoot) return _reject(b, FRAUD_WRONG_POST_ROOT);
        revert NoFraud();
    }

    /// @notice Prove the transitions do not chain from prevRoot to postRoot, or that a leaf is empty.
    function challengeLink(uint64 b, uint8 kind, Opening calldata x, Opening calldata y) external nonReentrant {
        Batch storage bt = _challengeable(b);
        if (kind == LINK_START) {
            _checkOpening(bt, x);
            if (x.index != 0) revert BadOpening();
            if (x.preRoot != bt.prevRoot) return _reject(b, FRAUD_BAD_START);
        } else if (kind == LINK_END) {
            _checkOpening(bt, x);
            if (x.index != bt.txCount - 1) revert BadOpening();
            if (x.postRoot != bt.postRoot) return _reject(b, FRAUD_BAD_END);
        } else if (kind == LINK_GAP) {
            _checkOpening(bt, x);
            _checkOpening(bt, y);
            if (y.index != x.index + 1) revert BadOpening();
            if (y.preRoot != x.postRoot) return _reject(b, FRAUD_BROKEN_CHAIN);
        } else if (kind == LINK_EMPTY) {
            if (x.index >= bt.txCount) revert BadOpening();
            if (Hashing.transitionsRoot(bytes32(0), x.index, x.proof, bt.txCount) != bt.transitionsRoot) {
                revert BadOpening();
            }
            return _reject(b, FRAUD_EMPTY_LEAF);
        } else {
            revert BadOpening();
        }
        revert NoFraud();
    }

    /// @notice Prove that the batch's committed plaintext does not rebuild its transitions.
    function challengeData(uint64 b, bytes32 salt, bytes calldata plaintext) external nonReentrant {
        Batch storage bt = _challengeable(b);
        if (keccak256(abi.encodePacked("EG.plain.v1", salt, plaintext)) != bt.plaintextHash) revert PlaintextMismatch();
        uint256 gasBefore = gasleft();
        try this.decodePlaintext(plaintext) returns (PlainTransition[] memory ts) {
            if (ts.length != bt.txCount) return _reject(b, FRAUD_DATA_MISMATCH);
            bytes32[] memory leaves = new bytes32[](ts.length);
            for (uint256 i; i < ts.length; ++i) {
                PlainTransition memory p = ts[i];
                bytes32 h;
                if (p.kind == Hashing.KIND_DEPOSIT) {
                    h = Hashing.depositTxHash(p.depositIndex, p.to, p.amount);
                } else if (p.kind == Hashing.KIND_TRANSFER) {
                    h = Hashing.userTxHash(Texts.transfer(address(this), p.from, p.to, p.amount, p.nonce), p.signature);
                } else if (p.kind == Hashing.KIND_EXIT) {
                    h = Hashing.userTxHash(Texts.exit(address(this), p.from, p.amount, p.nonce), p.signature);
                } else {
                    return _reject(b, FRAUD_DATA_MISMATCH);
                }
                // forge-lint: disable-next-line(unsafe-typecast)
                leaves[i] = Hashing.transitionLeaf(uint32(i), h, p.preRoot, p.postRoot); // i < txCount <= 1024
            }
            if (Hashing.transitionsRootOf(leaves) != bt.transitionsRoot) return _reject(b, FRAUD_DATA_MISMATCH);
            revert NoFraud();
        } catch {
            // A decode that ran out of gas says nothing about the data.
            if (gasleft() < gasBefore / 64) revert OutOfGas();
            return _reject(b, FRAUD_DATA_MISMATCH);
        }
    }

    /// @dev External so challengeData can catch a plaintext that does not decode.
    function decodePlaintext(bytes calldata plaintext) external pure returns (PlainTransition[] memory) {
        return abi.decode(plaintext, (PlainTransition[]));
    }

    function revealPlaintext(uint64 b, bytes32 salt, bytes calldata plaintext) external {
        if (b >= batchCount) revert NoSuchBatch(b);
        Batch storage bt = batches[b];
        if (bt.revealDeadline == 0 || bt.revealed) revert NoRevealPending(b);
        if (keccak256(abi.encodePacked("EG.plain.v1", salt, plaintext)) != bt.plaintextHash) revert PlaintextMismatch();
        bt.revealed = true;
        if (b == blockedFrom) blockedFrom = _nextPendingReveal(b + 1);
        emit PlaintextRevealed(b, salt);
    }

    function rejectUnrevealed(uint64 b) external nonReentrant {
        if (b >= batchCount) revert NoSuchBatch(b);
        Batch storage bt = batches[b];
        if (bt.revealDeadline == 0 || bt.revealed || block.timestamp <= bt.revealDeadline) revert NoRevealPending(b);
        _reject(b, FRAUD_UNREVEALED);
    }

    /// @notice Queue the unclaimed part of an account's exit total, proven against a final batch.
    /// Anyone may call it; payment always goes to the account itself.
    function claimExit(
        address account,
        uint64 b,
        uint256 balance,
        uint64 nonce,
        uint256 exitTotal,
        bytes32[] calldata siblings
    ) external returns (uint256 claimId) {
        if (!isFinal(b)) revert NotFinal(b);
        bytes32 root = Hashing.stateRoot(account, Hashing.accountLeaf(account, balance, nonce, exitTotal), siblings);
        if (root != batches[b].postRoot) revert ProofMismatch();
        uint256 already = claimedTotal[account];
        if (exitTotal <= already) revert NothingToClaim();
        claimedTotal[account] = exitTotal;
        claimId = claims.length;
        claims.push(Claim({account: account, batchIndex: b, vetoed: false, amount: exitTotal - already, paid: 0}));
        emit ExitQueued(claimId, account, exitTotal - already, b);
    }

    /// @notice Pay queued claims in order from the exit budget. Anyone may call it.
    function processQueue(uint256 maxSteps) external nonReentrant returns (uint256 paidTotal) {
        if (block.timestamp < frozenUntil) revert PayoutsFrozen(frozenUntil);
        _refill();
        uint256 head = queueHead;
        uint256 n = claims.length;
        for (uint256 s; s < maxSteps && head < n; ++s) {
            Claim storage cl = claims[head];
            if (cl.vetoed) {
                queueHead = ++head;
                continue;
            }
            uint256 pay = cl.amount - cl.paid;
            if (pay > tokens) pay = tokens;
            if (pay > escrow) pay = escrow;
            if (pay == 0) break;
            cl.paid += pay;
            tokens -= pay;
            escrow -= pay;
            paidTotal += pay;
            uint256 claimId = head;
            if (cl.paid == cl.amount) queueHead = ++head;
            // A recipient that refuses payment is credited instead, so it cannot block the queue.
            (bool ok,) = cl.account.call{value: pay, gas: 30_000}("");
            if (!ok) owed[cl.account] += pay;
            emit ExitPaid(claimId, cl.account, pay, cl.amount - cl.paid, !ok);
        }
    }

    function withdrawOwed() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingToClaim();
        owed[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit OwedWithdrawn(msg.sender, amount);
    }

    /// @notice A watcher's signed alarm freezes payouts. Anyone may relay it.
    function raiseAlarm(
        address watcher,
        uint64 b,
        uint8 reason,
        uint64 seq,
        bytes calldata pubkey,
        bytes calldata signature
    ) external {
        if (!isWatcher[watcher]) revert NotWatcher(watcher);
        if (reason < REASON_INVARIANT || reason > REASON_MANUAL) revert BadReason();
        if (seq != alarmSeq[watcher]) revert BadSequence(alarmSeq[watcher]);
        _requireSigned(watcher, pubkey, signature, Texts.alarm(address(this), watcher, b, reason, seq));

        alarmSeq[watcher] = seq + 1;
        uint64 count = freezeCount + 1;
        freezeCount = count;
        uint64 until = uint64(block.timestamp) + freezeDuration;
        if (until > frozenUntil) frozenUntil = until;

        if (reason == REASON_DATA_UNAVAILABLE && b < batchCount && !isFinal(b) && batches[b].revealDeadline == 0) {
            uint64 deadline = uint64(block.timestamp) + revealWindow;
            batches[b].revealDeadline = deadline;
            if (b < blockedFrom) blockedFrom = b;
            emit RevealDemanded(b, deadline);
        }
        emit AlarmRaised(watcher, seq, b, reason, frozenUntil, count);
    }

    /// @notice A quorum of watchers ends the current freeze. Signatures name the freeze count,
    /// so they cannot lift a later freeze.
    function resume(address[] calldata signers, bytes[] calldata pubkeys, bytes[] calldata signatures) external {
        if (block.timestamp >= frozenUntil) revert NotFrozen();
        uint64 count = freezeCount;
        _requireQuorum(signers, pubkeys, signatures, true, count);
        frozenUntil = uint64(block.timestamp);
        emit Resumed(count);
    }

    /// @notice While frozen, a quorum of watchers can drop one queued claim.
    function veto(
        uint256 claimId,
        address[] calldata signers,
        bytes[] calldata pubkeys,
        bytes[] calldata signatures
    ) external {
        if (block.timestamp >= frozenUntil) revert NotFrozen();
        if (claimId >= claims.length || claimId < queueHead || claims[claimId].vetoed) revert NoSuchClaim(claimId);
        _requireQuorum(signers, pubkeys, signatures, false, claimId);
        Claim storage cl = claims[claimId];
        cl.vetoed = true;
        emit ClaimVetoed(claimId, cl.amount - cl.paid);
    }

    function headRoot() public view returns (bytes32) {
        return batchCount == 0 ? bytes32(0) : batches[batchCount - 1].postRoot;
    }

    function headDepositsEnd() public view returns (uint64) {
        return batchCount == 0 ? 0 : batches[batchCount - 1].depositsEnd;
    }

    function isFinal(uint64 b) public view returns (bool) {
        if (b >= batchCount) return false;
        return block.timestamp >= batches[b].submittedAt + challengePeriod && b < blockedFrom;
    }

    function getBatch(uint64 b) external view returns (Batch memory) {
        if (b >= batchCount) revert NoSuchBatch(b);
        return batches[b];
    }

    function depositCount() external view returns (uint256) {
        return depositQueue.length;
    }

    function claimCount() external view returns (uint256) {
        return claims.length;
    }

    function watcherCount() external view returns (uint256) {
        return watchers.length;
    }

    function budgetNow() external view returns (uint256 available, uint256 capacity, uint256 refillPerHour) {
        uint256 e = escrow;
        capacity = (e * burstBps) / 10_000;
        refillPerHour = (e * refillBpsPerHour) / 10_000;
        uint256 t = tokens + (e * refillBpsPerHour * (block.timestamp - lastRefill)) / 36_000_000;
        available = t > capacity ? capacity : t;
    }

    function _bindIfNeeded(address account) internal {
        if (keyHash[account] != 0) return;
        bytes32 h = keccak256(PQC.usableKey(account));
        keyHash[account] = h;
        emit KeyBound(account, h);
    }

    function _requireSigned(address account, bytes calldata pubkey, bytes calldata signature, bytes memory text)
        internal
        view
    {
        bytes32 kh = keyHash[account];
        if (kh == 0) revert KeyNotBound(account);
        if (keccak256(pubkey) != kh) revert WrongKey(account);
        if (!PQC.verify(pubkey, signature, bytes.concat(signingPrefix, text))) revert BadSignature();
    }

    function _requireQuorum(
        address[] calldata signers,
        bytes[] calldata pubkeys,
        bytes[] calldata signatures,
        bool isResume,
        uint256 subject
    ) internal view {
        uint256 n = signers.length;
        if (n < resumeQuorum || pubkeys.length != n || signatures.length != n) revert BadQuorum();
        address prev;
        for (uint256 i; i < n; ++i) {
            address w = signers[i];
            // Ascending order makes the signers distinct.
            if (w <= prev || !isWatcher[w]) revert BadQuorum();
            prev = w;
            bytes memory text = isResume
                // forge-lint: disable-next-line(unsafe-typecast)
                ? Texts.resume(address(this), w, uint64(subject)) // subject is freezeCount, a uint64
                : Texts.veto(address(this), w, subject);
            _requireSigned(w, pubkeys[i], signatures[i], text);
        }
    }

    function _challengeable(uint64 b) internal view returns (Batch storage) {
        if (b >= batchCount) revert NoSuchBatch(b);
        if (isFinal(b)) revert BatchIsFinal(b);
        return batches[b];
    }

    function _checkOpening(Batch storage bt, Opening calldata t) internal view {
        if (t.index >= bt.txCount) revert BadOpening();
        bytes32 leaf = Hashing.transitionLeaf(t.index, t.txHash, t.preRoot, t.postRoot);
        if (Hashing.transitionsRoot(leaf, t.index, t.proof, bt.txCount) != bt.transitionsRoot) revert BadOpening();
    }

    function _requireLeaf(AccountProof calldata p, address expected, bytes32 root) internal pure {
        if (p.account != expected) revert ProofMismatch();
        bytes32 leaf = Hashing.accountLeaf(p.account, p.balance, p.nonce, p.exitTotal);
        if (Hashing.stateRoot(p.account, leaf, p.siblings) != root) revert ProofMismatch();
    }

    function _nextPendingReveal(uint64 from) internal view returns (uint64) {
        for (uint64 i = from; i < batchCount; ++i) {
            Batch storage bt = batches[i];
            if (bt.revealDeadline != 0 && !bt.revealed) return i;
        }
        return NONE;
    }

    /// @dev Drops batch b and every later batch, and slashes the whole bond: half to the
    /// challenger, half into the escrow.
    function _reject(uint64 b, uint8 reason) internal {
        batchCount = b;
        if (blockedFrom >= b) blockedFrom = NONE;
        uint256 slashed = bond;
        bond = 0;
        uint256 reward = slashed / 2;
        escrow += slashed - reward;
        emit BatchRejected(b, msg.sender, reason, slashed);
        if (reward > 0) {
            (bool ok,) = msg.sender.call{value: reward, gas: 30_000}("");
            if (!ok) owed[msg.sender] += reward;
        }
    }

    function _refill() internal {
        uint256 e = escrow;
        uint256 cap = (e * burstBps) / 10_000;
        uint256 t = tokens + (e * refillBpsPerHour * (block.timestamp - lastRefill)) / 36_000_000;
        tokens = t > cap ? cap : t;
        lastRefill = uint64(block.timestamp);
    }
}
