// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Adjudicator} from "./Adjudicator.sol";
import {Operators} from "./Operators.sol";
import {PromiseCourt} from "./PromiseCourt.sol";
import {Governor} from "./governor/Governor.sol";
import {Hashing} from "./lib/Hashing.sol";
import {
    AccountProof,
    Batch,
    BatchHeader,
    BatchView,
    Fraud,
    InboxView,
    Opening,
    StateOpening,
    TransitionContext,
    TxBody
} from "./Types.sol";

/// @title Exit Governor
/// @notice A payments rollup bridge that cannot be drained faster than its watchers can react,
/// whose ledger the public cannot read, and whose accounts a stolen key cannot empty. Batches need
/// the active sequencer's ML-DSA-87 signature and books that balance against the deposits counted
/// here; anyone can prove a wrong batch, which drops it before it is final and convicts it after;
/// exits are paid to any address from a budget sized to the escrow; users can force any signed
/// transaction; a bonded watcher replaces a sequencer that stops; and if every operator stops,
/// everyone leaves through the escape hatch. Bonds and takeovers live in Operators. No admin key.
/// See SPEC.md.
contract ExitGovernor is Governor {
    struct Config {
        string chainId;
        address sequencer;
        address[] watchers;
        address[] readers;
        Adjudicator adjudicator;
        uint8 resumeQuorum;
        uint64 challengePeriod;
        uint64 slowPeriod;
        uint64 revealWindow;
        uint64 freezeDuration;
        uint64 inclusionDelay;
        uint64 takeoverDelay;
        uint64 hatchDelay;
        uint64 policyDelay;
        uint64 answerWindow;
        uint16 burstBps;
        uint16 refillBpsPerHour;
        uint16 bondBps;
        uint256 budgetFloor;
        uint256 bondFloor;
        uint256 minDeposit;
        uint256 minExit;
        uint32 maxTxsPerBatch;
    }

    /// @dev `account` is the depositor or the signer; `data` is a deposit's commitment or a forced
    /// transfer's reference; `inner` is a forced transaction's kind.
    struct Entry {
        address account;
        uint8 kind;
        uint8 inner;
        uint64 time;
        address to;
        uint64 nonce;
        uint256 amount;
        bytes32 data;
    }

    uint256 public constant UQOR = 1e12;
    uint64 private constant NONE = type(uint64).max;

    Adjudicator public immutable adjudicator;
    Operators public immutable operators;
    address public immutable promiseCourt;
    uint64 public immutable challengePeriod;
    uint64 public immutable slowPeriod;
    uint64 public immutable revealWindow;
    uint64 public immutable inclusionDelay;
    uint64 public immutable hatchDelay;
    uint64 public immutable policyDelay;
    uint256 public immutable minDeposit;
    uint256 public immutable minExit;
    uint32 public immutable maxTxsPerBatch;

    /// @notice Accounts that read every batch and deposit, and may demand data they cannot open.
    mapping(address => bool) public isReader;

    Entry[] public inbox;
    mapping(uint256 => Batch) internal batches;
    uint64 public batchCount;
    /// @notice Batches below this index have each been attested.
    uint64 public attestedCount;
    /// @notice Lowest batch with an unanswered reveal; it and every later batch cannot finalize.
    uint64 public blockedFrom = NONE;
    /// @dev Final batches proven wrong after the fact; each emitted BatchConvicted.
    mapping(uint256 => bool) internal convicted;

    /// @notice Payouts already queued, keyed by (batch << 32) | position.
    mapping(uint256 => bool) public payoutClaimed;

    bool public hatchOpen;
    uint64 public hatchOpenedAt;
    uint64 public hatchInboxEnd;
    bytes32 public hatchRoot;
    mapping(address => bool) public hatchExited;
    mapping(uint256 => bool) public refunded;

    event DepositQueued(
        uint64 indexed inboxIndex, address indexed depositor, uint256 amount, bytes32 commitment, bytes sealedOpening
    );
    event ForcedTxQueued(
        uint64 indexed inboxIndex, address indexed from, uint8 kind, address to, uint256 amount, uint64 nonce
    );
    event BatchSubmitted(
        uint64 indexed index,
        bytes32 prevState,
        bytes32 postState,
        bytes32 accountsRoot,
        uint256 supply,
        uint256 exited,
        bytes32 transitionsRoot,
        uint32 txCount,
        uint64 inboxStart,
        uint64 inboxEnd,
        uint64 time,
        bytes32 dataHash,
        bytes32 plaintextHash,
        address signer
    );
    event BatchAttested(uint64 indexed index, address indexed signer);
    event BatchRejected(uint64 indexed index, address indexed challenger, uint8 reason, uint256 slashed);
    event BatchConvicted(uint64 indexed index, address indexed challenger, uint8 reason, uint256 slashed);
    event RevealDemanded(uint64 indexed index, uint64 deadline);
    event DataDemanded(uint64 indexed index, address indexed reader);
    event PlaintextRevealed(uint64 indexed index, bytes32 salt);
    event ExitClaimed(uint256 indexed claimId, uint64 indexed batchIndex, uint32 position);
    event HatchOpened(uint64 batches, uint64 inboxEnd, bytes32 accountsRoot);
    event HatchExitQueued(uint256 indexed claimId, address indexed account);
    event DepositRefunded(uint256 indexed claimId, uint64 indexed inboxIndex);
    event PromisePaid(uint256 indexed claimId, address indexed to, uint256 amount);

    error BadAmount();
    error BadHeader();
    error Unbalanced(uint256 deposited, uint256 supply, uint256 exited);
    error InboxOverdue(uint64 inboxIndex);
    error NoSuchBatch(uint64 index);
    error NotFinal(uint64 index);
    error NotReader(address account);
    error ProofMismatch();
    error AlreadyClaimed();
    error AlreadyConvicted(uint64 index);
    error NoFraud();
    error PlaintextMismatch();
    error NoRevealPending(uint64 index);
    error HatchIsOpen();
    error HatchNotOpen();
    error HatchNotDue();
    error NoSuchEntry(uint64 inboxIndex);
    error BadKind(uint8 kind);
    error NotCourt();
    error NotOperators();

    constructor(Config memory c)
        payable
        Governor(
            c.chainId, c.watchers, c.resumeQuorum, c.freezeDuration, c.burstBps, c.refillBpsPerHour, c.budgetFloor
        )
    {
        if (address(c.adjudicator).code.length == 0) revert BadConfig();
        if (c.challengePeriod == 0 || c.slowPeriod < c.challengePeriod || c.revealWindow == 0) revert BadConfig();
        if (c.inclusionDelay == 0 || c.takeoverDelay <= c.inclusionDelay || c.hatchDelay <= c.takeoverDelay) {
            revert BadConfig();
        }
        if (c.policyDelay == 0 || c.answerWindow == 0) revert BadConfig();
        if (c.maxTxsPerBatch == 0 || c.maxTxsPerBatch > 1024) revert BadConfig();
        if (c.minDeposit == 0 || c.minDeposit % UQOR != 0 || c.minExit == 0 || c.minExit % UQOR != 0) {
            revert BadConfig();
        }
        if (c.bondFloor == 0 || c.bondBps > 10_000 || c.readers.length > 16) revert BadConfig();

        adjudicator = c.adjudicator;
        challengePeriod = c.challengePeriod;
        slowPeriod = c.slowPeriod;
        revealWindow = c.revealWindow;
        inclusionDelay = c.inclusionDelay;
        hatchDelay = c.hatchDelay;
        policyDelay = c.policyDelay;
        minDeposit = c.minDeposit;
        minExit = c.minExit;
        maxTxsPerBatch = c.maxTxsPerBatch;

        _bindIfNeeded(c.sequencer);
        for (uint256 i; i < c.readers.length; ++i) {
            address r = c.readers[i];
            if (r == address(0) || isReader[r]) revert BadConfig();
            _bindIfNeeded(r);
            isReader[r] = true;
        }
        Operators ops = new Operators{value: msg.value}(
            c.sequencer, c.watchers, c.bondFloor, c.bondBps, c.takeoverDelay, c.slowPeriod, msg.sender
        );
        operators = ops;
        address court = address(new PromiseCourt(c.answerWindow, address(ops)));
        promiseCourt = court;
        ops.setCourt(court);
    }

    /// @notice QOR arrives here outside deposits only from bonds the operators contract gives up.
    receive() external payable {
        if (msg.sender != address(operators)) revert NotOperators();
    }

    /// @notice Deposit for the recipient a commitment names (SPEC.md section 7). The opening is
    /// sealed to the operators and the readers; only the commitment is stored.
    function deposit(bytes32 commitment, bytes calldata sealedOpening) external payable {
        if (hatchOpen) revert HatchIsOpen();
        if (msg.value < minDeposit || msg.value % UQOR != 0) revert BadAmount();
        uint64 index = uint64(inbox.length);
        inbox.push(
            Entry(msg.sender, Hashing.KIND_DEPOSIT, 0, uint64(block.timestamp), address(0), 0, msg.value, commitment)
        );
        _addToEscrow(msg.value);
        emit DepositQueued(index, msg.sender, msg.value, commitment, sealedOpening);
    }

    /// @notice Queue a signed transaction on chain, past a sequencer that ignores it. Anyone may
    /// relay it. Batches must consume it within inclusionDelay; it takes effect if it is valid then.
    function forceTx(
        uint8 kind,
        address from,
        address to,
        uint256 amount,
        uint64 nonce,
        bytes32 ref,
        bytes calldata pubkey,
        bytes calldata signature
    ) external {
        if (hatchOpen) revert HatchIsOpen();
        if (!Hashing.isUserKind(kind)) revert BadKind(kind);
        _bindIfNeeded(from);
        _requireKey(from, pubkey);
        if (!adjudicator.txSigned(signingPrefix, address(this), kind, from, to, amount, nonce, ref, pubkey, signature))
        {
            revert BadSignature();
        }
        uint64 index = uint64(inbox.length);
        inbox.push(Entry(from, Hashing.KIND_FORCED, kind, uint64(block.timestamp), to, nonce, amount, ref));
        emit ForcedTxQueued(index, from, kind, to, amount, nonce);
    }

    /// @notice Anyone may relay a batch; the active sequencer's signature is what authorizes it, and
    /// its bond must cover the escrow's share (Operators.minBond).
    function submitBatch(
        BatchHeader calldata h,
        bytes calldata pubkey,
        bytes calldata signature,
        bytes calldata sealedPayload
    ) external {
        if (hatchOpen) revert HatchIsOpen();
        address signer = operators.signBatch(h.index);
        uint64 start = headInboxEnd();
        if (
            h.index != batchCount || h.prevState != headState() || h.txCount == 0 || h.txCount > maxTxsPerBatch
                || h.inboxStart != start || h.inboxEnd < start || h.inboxEnd > inbox.length
                || h.inboxEnd - start > h.txCount || keccak256(sealedPayload) != h.dataHash || h.time < _headTime()
                || h.time > block.timestamp
        ) revert BadHeader();

        (uint256 prevSupply, uint256 prevExited) = _headTotals();
        uint256 deposited = prevSupply + prevExited;
        for (uint64 k = start; k < h.inboxEnd; ++k) {
            Entry storage e = inbox[k];
            if (e.kind == Hashing.KIND_DEPOSIT) deposited += e.amount;
        }
        if (h.supply + h.exited != deposited || h.exited < prevExited) revert Unbalanced(deposited, h.supply, h.exited);

        if (
            h.inboxEnd < inbox.length && block.timestamp >= inbox[h.inboxEnd].time + inclusionDelay
                && (h.inboxEnd - start != h.txCount || h.txCount != maxTxsPerBatch)
        ) revert InboxOverdue(h.inboxEnd);

        _requireKey(signer, pubkey);
        if (!adjudicator.batchSigned(signingPrefix, address(this), h, pubkey, signature)) revert BadSignature();

        bytes32 post = Hashing.state(h.accountsRoot, h.supply, h.exited);
        batches[h.index] = Batch({
            postState: post,
            accountsRoot: h.accountsRoot,
            transitionsRoot: h.transitionsRoot,
            dataHash: h.dataHash,
            plaintextHash: h.plaintextHash,
            supply: h.supply,
            exited: h.exited,
            inboxStart: h.inboxStart,
            inboxEnd: h.inboxEnd,
            submittedAt: uint64(block.timestamp),
            time: h.time,
            txCount: h.txCount,
            revealDeadline: 0,
            revealed: false,
            attester: address(0),
            signer: signer
        });
        batchCount = h.index + 1;
        emit BatchSubmitted(
            h.index,
            h.prevState,
            post,
            h.accountsRoot,
            h.supply,
            h.exited,
            h.transitionsRoot,
            h.txCount,
            h.inboxStart,
            h.inboxEnd,
            h.time,
            h.dataHash,
            h.plaintextHash,
            signer
        );
    }

    /// @notice Records a vouch for the next batch, which Operators.attest has checked: a bonded
    /// operator's signature, from someone other than the batch's signer. An attested batch becomes
    /// final after challengePeriod instead of slowPeriod. Only the operators contract.
    function recordAttest(uint64 b, address signer) external {
        if (msg.sender != address(operators)) revert NotOperators();
        if (hatchOpen || b != attestedCount || b >= batchCount) revert NoSuchBatch(b);
        batches[b].attester = signer;
        attestedCount = b + 1;
        emit BatchAttested(b, signer);
    }

    /// @notice A reader that cannot open a batch demands its data. Unlike a watcher's alarm, it does
    /// not freeze payouts. Anyone may relay it.
    function demandReveal(uint64 b, address reader, bytes calldata pubkey, bytes calldata signature) external {
        if (!isReader[reader]) revert NotReader(reader);
        if (b >= batchCount) revert NoSuchBatch(b);
        _requireKey(reader, pubkey);
        if (!adjudicator.demandSigned(signingPrefix, address(this), reader, b, batches[b].dataHash, pubkey, signature)) {
            revert BadSignature();
        }
        emit DataDemanded(b, reader);
        _demand(b);
    }

    /// @notice Prove one transition wrong. See Adjudicator.checkTransition for the arguments.
    function challengeTransition(
        uint64 b,
        Opening calldata t,
        StateOpening calldata pre,
        StateOpening calldata post,
        TxBody calldata txb,
        AccountProof calldata first,
        AccountProof calldata second,
        bytes calldata pubkey
    ) external nonReentrant {
        Batch storage bt = _live(b);
        InboxView memory entry;
        if (txb.inboxIndex < inbox.length) {
            Entry storage e = inbox[txb.inboxIndex];
            entry = InboxView(e.kind, e.inner, e.account, e.to, e.amount, e.nonce, e.data);
        }
        TransitionContext memory ctx = TransitionContext(
            address(this), signingPrefix, _view(b, bt), entry, keyHash[txb.from], minExit, policyDelay
        );
        _settle(b, adjudicator.checkTransition(ctx, t, pre, post, txb, first, second, pubkey));
    }

    /// @notice Prove the transitions do not chain from prevState to postState, or that a leaf is empty.
    function challengeLink(uint64 b, uint8 kind, Opening calldata x, Opening calldata y) external nonReentrant {
        Batch storage bt = _live(b);
        _settle(b, adjudicator.checkLink(_view(b, bt), kind, x, y));
    }

    /// @notice Prove that the batch's committed plaintext does not rebuild its transitions.
    function challengeData(uint64 b, bytes32 salt, bytes calldata plaintext) external nonReentrant {
        Batch storage bt = _live(b);
        if (keccak256(abi.encodePacked("EG.plain.v3", salt, plaintext)) != bt.plaintextHash) revert PlaintextMismatch();
        _settle(b, adjudicator.checkData(address(this), _view(b, bt), plaintext));
    }

    function revealPlaintext(uint64 b, bytes32 salt, bytes calldata plaintext) external {
        if (b >= batchCount) revert NoSuchBatch(b);
        Batch storage bt = batches[b];
        if (bt.revealDeadline == 0 || bt.revealed) revert NoRevealPending(b);
        if (keccak256(abi.encodePacked("EG.plain.v3", salt, plaintext)) != bt.plaintextHash) revert PlaintextMismatch();
        bt.revealed = true;
        if (b == blockedFrom) blockedFrom = _nextPendingReveal(b + 1);
        emit PlaintextRevealed(b, salt);
    }

    function rejectUnrevealed(uint64 b) external nonReentrant {
        if (b >= batchCount) revert NoSuchBatch(b);
        Batch storage bt = batches[b];
        if (bt.revealDeadline == 0 || bt.revealed || block.timestamp <= bt.revealDeadline) revert NoRevealPending(b);
        _reject(b, Fraud.UNREVEALED);
    }

    /// @notice Queue the payout recorded in a final batch's transition. Anyone may call it; the
    /// payout goes to the address the exit named, and the claim does not reveal who paid.
    function claimPayout(uint64 b, Opening calldata t) external returns (uint256 claimId) {
        if (!isFinal(b)) revert NotFinal(b);
        Batch storage bt = batches[b];
        if (t.payAmount == 0) revert NothingToClaim();
        if (adjudicator.openingRoot(t, bt.txCount) != bt.transitionsRoot) revert ProofMismatch();
        uint256 key = (uint256(b) << 32) | t.index;
        if (payoutClaimed[key]) revert AlreadyClaimed();
        payoutClaimed[key] = true;
        claimId = _queuePayout(t.payTo, t.payAmount);
        emit ExitClaimed(claimId, b, t.index);
    }

    /// @notice Close the rollup when no operator has taken an inbox entry for hatchDelay and every
    /// live batch is final. The last sequencer's bond then pays for carrying the accounts out.
    /// Anyone may call it.
    function openHatch() external {
        if (hatchOpen) revert HatchIsOpen();
        uint64 next = headInboxEnd();
        if (next >= inbox.length || block.timestamp < inbox[next].time + hatchDelay) revert HatchNotDue();
        if (batchCount > 0 && !isFinal(batchCount - 1)) revert NotFinal(batchCount - 1);
        hatchOpen = true;
        hatchOpenedAt = uint64(block.timestamp);
        hatchInboxEnd = next;
        bytes32 root = batchCount == 0 ? bytes32(0) : batches[batchCount - 1].accountsRoot;
        hatchRoot = root;
        operators.closeOut();
        emit HatchOpened(batchCount, next, root);
    }

    /// @notice Queue an account's whole balance in the hatch state, paid to the account itself. Its
    /// policy does not apply: the money can only go to the account's own address. The caller is
    /// paid from the hatch pool.
    function hatchExit(AccountProof calldata p) external returns (uint256 claimId) {
        if (!hatchOpen) revert HatchNotOpen();
        if (hatchExited[p.account] || p.balance == 0) revert NothingToClaim();
        if (adjudicator.accountsRootOf(p) != hatchRoot) revert ProofMismatch();
        hatchExited[p.account] = true;
        claimId = _queuePayout(p.account, p.balance);
        emit HatchExitQueued(claimId, p.account);
        operators.rewardHatch(msg.sender);
    }

    /// @notice Queue the refund of a deposit no batch consumed before the hatch opened. The caller
    /// is paid from the hatch pool.
    function refundDeposit(uint64 k) external returns (uint256 claimId) {
        if (!hatchOpen) revert HatchNotOpen();
        if (k < hatchInboxEnd || k >= inbox.length) revert NoSuchEntry(k);
        Entry storage e = inbox[k];
        if (e.kind != Hashing.KIND_DEPOSIT || refunded[k]) revert NothingToClaim();
        refunded[k] = true;
        claimId = _queuePayout(e.account, e.amount);
        emit DepositRefunded(claimId, k);
        operators.rewardHatch(msg.sender);
    }

    /// @notice Pay a broken promise from its signer's bond, through the queue. Only the promise court.
    function payPromise(address operator, address to, uint256 amount) external returns (uint256 claimId, uint256 paid) {
        if (msg.sender != promiseCourt) revert NotCourt();
        paid = operators.take(operator, amount);
        if (paid == 0) return (0, 0);
        _addToEscrow(paid);
        claimId = _queuePayout(to, paid);
        emit PromisePaid(claimId, to, paid);
    }

    function headState() public view returns (bytes32) {
        return batchCount == 0 ? Hashing.GENESIS : batches[batchCount - 1].postState;
    }

    function headInboxEnd() public view returns (uint64) {
        return batchCount == 0 ? 0 : batches[batchCount - 1].inboxEnd;
    }

    function isFinal(uint64 b) public view returns (bool) {
        if (b >= batchCount || b >= blockedFrom) return false;
        uint64 wait = b < attestedCount ? challengePeriod : slowPeriod;
        return block.timestamp >= batches[b].submittedAt + wait;
    }

    function getBatch(uint64 b) external view returns (Batch memory) {
        if (b >= batchCount) revert NoSuchBatch(b);
        return batches[b];
    }

    function inboxLength() external view returns (uint256) {
        return inbox.length;
    }

    function _headTime() internal view returns (uint64) {
        return batchCount == 0 ? 0 : batches[batchCount - 1].time;
    }

    function _headTotals() internal view returns (uint256 supply, uint256 exited) {
        if (batchCount == 0) return (0, 0);
        Batch storage bt = batches[batchCount - 1];
        return (bt.supply, bt.exited);
    }

    /// @dev An alarm about unreadable data demands a reveal, unless someone has vouched for the batch.
    function _onAlarm(uint64 b, uint8 reason) internal override {
        if (reason == REASON_DATA_UNAVAILABLE && b < batchCount) _demand(b);
    }

    /// @dev Starts a reveal obligation on a batch nobody vouched for that is not final, once.
    function _demand(uint64 b) internal {
        if (b < attestedCount || isFinal(b)) return;
        Batch storage bt = batches[b];
        if (bt.revealDeadline != 0) return;
        uint64 deadline = uint64(block.timestamp) + revealWindow;
        bt.revealDeadline = deadline;
        if (b < blockedFrom) blockedFrom = b;
        emit RevealDemanded(b, deadline);
    }

    function _live(uint64 b) internal view returns (Batch storage) {
        if (b >= batchCount) revert NoSuchBatch(b);
        return batches[b];
    }

    function _view(uint64 b, Batch storage bt) internal view returns (BatchView memory) {
        bytes32 prev = b == 0 ? Hashing.GENESIS : batches[b - 1].postState;
        return BatchView(prev, bt.postState, bt.transitionsRoot, bt.txCount, bt.inboxStart, bt.inboxEnd, bt.time);
    }

    /// @dev Drops a wrong batch that is not final; convicts one that is.
    function _settle(uint64 b, uint8 fraud) internal {
        if (fraud == Fraud.NONE) revert NoFraud();
        if (isFinal(b)) _convict(b, fraud);
        else _reject(b, fraud);
    }

    function _nextPendingReveal(uint64 from) internal view returns (uint64) {
        for (uint64 i = from; i < batchCount; ++i) {
            Batch storage bt = batches[i];
            if (bt.revealDeadline != 0 && !bt.revealed) return i;
        }
        return NONE;
    }

    /// @dev Drops batch b and every later batch, and slashes the bonds of b's signer and voucher.
    function _reject(uint64 b, uint8 reason) internal {
        Batch storage bt = batches[b];
        uint256 slashed = operators.slash(bt.signer, bt.attester);
        batchCount = b;
        if (blockedFrom >= b) blockedFrom = NONE;
        if (attestedCount > b) attestedCount = b;
        emit BatchRejected(b, msg.sender, reason, slashed);
        _share(slashed);
    }

    /// @dev A final batch proven wrong stays, since later batches build on it and may be paid out,
    /// but its signer and voucher are slashed and payouts freeze so the watchers can veto its claims.
    function _convict(uint64 b, uint8 reason) internal {
        if (convicted[b]) revert AlreadyConvicted(b);
        convicted[b] = true;
        Batch storage bt = batches[b];
        uint256 slashed = operators.slash(bt.signer, bt.attester);
        _freeze();
        emit BatchConvicted(b, msg.sender, reason, slashed);
        _share(slashed);
    }

    /// @dev Half of a slashed amount to the challenger, half into the escrow.
    function _share(uint256 slashed) internal {
        uint256 reward = slashed / 2;
        _addToEscrow(slashed - reward);
        if (reward > 0) {
            (bool ok,) = msg.sender.call{value: reward, gas: 30_000}("");
            if (!ok) owed[msg.sender] += reward;
        }
    }
}
