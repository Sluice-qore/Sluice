// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Adjudicator} from "../../src/Adjudicator.sol";
import {ExitGovernor} from "../../src/ExitGovernor.sol";
import {Hatch} from "../../src/Hatch.sol";
import {Operators} from "../../src/Operators.sol";
import {
    AccountProof, Batch, BatchHeader, Opening, PlainTransition, Policy, StateOpening, TxBody
} from "../../src/Types.sol";
import {Hashing} from "../../src/lib/Hashing.sol";
import {Policies} from "../../src/lib/Policies.sol";
import {Texts} from "../../src/lib/Texts.sol";
import {FakeMLDSA, MockPqcKeyStatus, MockPqcVerify} from "../mocks/MockPQC.sol";

library SMT {
    /// Root of the tree holding `leaves` at `keys`, and the 160 siblings of `target`.
    function compute(address[] memory keys, bytes32[] memory leaves, address target)
        internal
        pure
        returns (bytes32 root, bytes32[] memory siblings)
    {
        uint256 m = keys.length;
        uint256[] memory prefix = new uint256[](m);
        bytes32[] memory hash = new bytes32[](m);
        for (uint256 i; i < m; ++i) {
            prefix[i] = uint160(keys[i]);
            hash[i] = leaves[i];
        }
        siblings = new bytes32[](160);
        uint256 t = uint160(target);
        for (uint256 l; l < 160; ++l) {
            uint256 want = (t >> l) ^ 1;
            for (uint256 j; j < m; ++j) {
                if (prefix[j] == want) {
                    siblings[l] = hash[j];
                    break;
                }
            }
            bool[] memory used = new bool[](m);
            uint256 k;
            for (uint256 i; i < m; ++i) {
                if (used[i]) continue;
                used[i] = true;
                uint256 p = prefix[i];
                bytes32 other;
                for (uint256 j = i + 1; j < m; ++j) {
                    if (!used[j] && prefix[j] == (p ^ 1)) {
                        used[j] = true;
                        other = hash[j];
                        break;
                    }
                }
                bytes32 h = (p & 1) == 0 ? Hashing.pair(hash[i], other) : Hashing.pair(other, hash[i]);
                prefix[k] = p >> 1;
                hash[k] = h;
                ++k;
            }
            m = k;
        }
        root = m == 0 ? bytes32(0) : hash[0];
    }
}

abstract contract Harness is Test {
    struct Acct {
        uint256 balance;
        uint64 nonce;
        bytes32 blind;
        Policy policy;
    }

    /// One transition with everything needed to submit or challenge it.
    struct Step {
        TxBody body;
        bytes32 txHash;
        StateOpening pre;
        StateOpening post;
        address payTo;
        uint256 payAmount;
        bytes32 blind;
        AccountProof first;
        AccountProof second;
    }

    struct Built {
        BatchHeader header;
        bytes32[] leaves;
        bytes32 salt;
        bytes plaintext;
        bytes sealedPayload;
        bytes signature;
    }

    struct DepositOpening {
        address recipient;
        bytes32 salt;
    }

    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;
    string constant CHAIN_ID = "qorechain-diana";
    uint32 constant MAX_TXS = 4;
    uint64 constant POLICY_DELAY = 86400;
    uint64 constant ANSWER_WINDOW = 3600;
    uint64 constant TAKEOVER_DELAY = 1800;
    uint64 constant HATCH_DELAY = 7200;

    uint256 constant BOND = 10 ether;

    ExitGovernor gov;
    Operators ops;
    Hatch hatch;
    Adjudicator adjudicator;
    address seq = makeAddr("sequencer");
    address w1 = makeAddr("watcher1");
    address w2 = makeAddr("watcher2");
    /// The two readers: they read every batch and may demand data, nothing more.
    address auditor = makeAddr("auditor");
    address reader = makeAddr("reader");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    /// A payout destination with no key and no account in the rollup.
    address dave = makeAddr("dave");
    address challenger = makeAddr("challenger");
    /// The operator whose key signs the batches the harness builds; tests that take over set it.
    address active = seq;

    address[] keys;
    mapping(address => Acct) acct;
    mapping(address => bool) known;
    mapping(uint64 => DepositOpening) openings;
    uint256 supply;
    uint256 exited;

    function setUp() public virtual {
        vm.etch(VERIFY, address(new MockPqcVerify()).code);
        vm.etch(KEY_STATUS, address(new MockPqcKeyStatus()).code);
        address[9] memory actors = [seq, w1, w2, auditor, reader, alice, bob, carol, challenger];
        for (uint256 i; i < actors.length; ++i) {
            _register(actors[i]);
            vm.deal(actors[i], 1_000 ether);
        }
        adjudicator = new Adjudicator();
        deploy(config());
    }

    /// Deploys with the first sequencer bonded, and both watchers bonded so they can vouch.
    function deploy(ExitGovernor.Config memory c) internal {
        c.hatch = hatchFor(HATCH_DELAY, c.adjudicator);
        gov = new ExitGovernor{value: BOND}(c);
        ops = gov.operators();
        hatch = gov.hatch();
        ops.postBond{value: BOND}(w1);
        ops.postBond{value: BOND}(w2);
    }

    /// A hatch naming the governor this contract deploys next, as the deploy script does.
    function hatchFor(uint64 delay, Adjudicator adj) internal returns (Hatch) {
        return new Hatch(vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1), delay, adj);
    }

    function readers() internal view returns (address[] memory rs) {
        rs = new address[](2);
        (rs[0], rs[1]) = (auditor, reader);
    }

    function config() internal view returns (ExitGovernor.Config memory c) {
        c = ExitGovernor.Config({
            chainId: CHAIN_ID,
            sequencer: seq,
            watchers: sortedWatchers(),
            readers: readers(),
            adjudicator: adjudicator,
            resumeQuorum: 2,
            challengePeriod: 3600,
            slowPeriod: 86400,
            revealWindow: 1800,
            freezeDuration: 21600,
            inclusionDelay: 600,
            takeoverDelay: TAKEOVER_DELAY,
            hatch: Hatch(address(0)),
            policyDelay: POLICY_DELAY,
            answerWindow: ANSWER_WINDOW,
            burstBps: 200,
            refillBpsPerHour: 2000,
            bondBps: 0,
            budgetFloor: 10 ether,
            bondFloor: BOND,
            minDeposit: 1 ether,
            minExit: 0.1 ether,
            maxTxsPerBatch: MAX_TXS
        });
    }

    function _register(address who) internal {
        MockPqcKeyStatus(KEY_STATUS).set(who, true, 1, FakeMLDSA.pubkeyFor(who), true);
    }

    function pk(address who) internal pure returns (bytes memory) {
        return FakeMLDSA.pubkeyFor(who);
    }

    function sign(address who, bytes memory text) internal view returns (bytes memory) {
        return FakeMLDSA.sign(pk(who), bytes.concat(gov.signingPrefix(), text));
    }

    function sortedWatchers() internal view returns (address[] memory ws) {
        ws = new address[](2);
        (ws[0], ws[1]) = w1 < w2 ? (w1, w2) : (w2, w1);
    }

    function blindFor(address a) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("blind", a));
    }

    function nowTime() internal view returns (uint64) {
        return uint64(block.timestamp);
    }

    // Inbox

    /// A deposit by `from` for `recipient`. The opening is kept for the model, as the sequencer would open it.
    function depositFor(address from, address recipient, uint256 amount) internal returns (uint64 index) {
        index = uint64(gov.inboxLength());
        bytes32 salt = keccak256(abi.encodePacked("deposit salt", index));
        openings[index] = DepositOpening(recipient, salt);
        vm.prank(from);
        gov.deposit{value: amount}(Hashing.commitment(recipient, salt), abi.encode(recipient, salt));
    }

    function depositAs(address who, uint256 amount) internal returns (uint64) {
        return depositFor(who, who, amount);
    }

    function txText(uint8 kind, address from, address to, uint256 amount, uint64 nonce, bytes32 ref)
        internal
        view
        returns (bytes memory)
    {
        return Texts.userTx(address(gov), kind, from, to, amount, nonce, ref);
    }

    function exitText(address from, address to, uint256 amount, uint64 nonce) internal view returns (bytes memory) {
        return txText(Hashing.KIND_EXIT, from, to, amount, nonce, 0);
    }

    function forceAs(uint8 kind, address from, address to, uint256 amount, uint64 nonce, bytes32 ref)
        internal
        returns (uint64 index)
    {
        index = uint64(gov.inboxLength());
        gov.forceTx(kind, from, to, amount, nonce, ref, pk(from), sign(from, txText(kind, from, to, amount, nonce, ref)));
    }

    function forceExitAs(address from, address to, uint256 amount, uint64 nonce) internal returns (uint64) {
        return forceAs(Hashing.KIND_EXIT, from, to, amount, nonce, 0);
    }

    // Model state

    function _touch(address a) internal {
        if (!known[a]) {
            known[a] = true;
            keys.push(a);
        }
    }

    function leafOfAccount(address a) internal view returns (bytes32) {
        Acct storage s = acct[a];
        return Hashing.accountLeaf(a, s.balance, s.nonce, s.blind, Hashing.policyHash(s.policy));
    }

    function _leaves() internal view returns (bytes32[] memory out) {
        out = new bytes32[](keys.length);
        for (uint256 i; i < keys.length; ++i) {
            out[i] = leafOfAccount(keys[i]);
        }
    }

    function accountsRoot() internal view returns (bytes32 r) {
        (r,) = SMT.compute(keys, _leaves(), address(0));
    }

    function current() internal view returns (StateOpening memory) {
        return StateOpening(accountsRoot(), supply, exited);
    }

    function digest(StateOpening memory s) internal pure returns (bytes32) {
        return Hashing.state(s.accountsRoot, s.supply, s.exited);
    }

    function proofOf(address a) internal view returns (AccountProof memory p) {
        (, bytes32[] memory sib) = SMT.compute(keys, _leaves(), a);
        Acct storage s = acct[a];
        p = AccountProof(a, s.balance, s.nonce, s.blind, s.policy, sib);
    }

    function isEmpty(address a) internal view returns (bool) {
        Acct storage s = acct[a];
        return s.balance == 0 && s.nonce == 0 && Hashing.policyHash(s.policy) == 0;
    }

    /// Gives a leaf being created its blind, and records it on the step.
    function _create(Step memory st, address a) internal {
        if (!isEmpty(a)) return;
        acct[a].blind = blindFor(a);
        st.blind = acct[a].blind;
    }

    // Steps applied to the model

    /// Applies a signed transaction by the rules of SPEC.md section 8, at the current time.
    /// Returns false, changing nothing, when a rule fails.
    function _run(Step memory st, uint8 kind, address from, address to, uint256 amount, uint64 nonce, bytes32 ref)
        internal
        returns (bool)
    {
        _touch(from);
        _touch(to);
        st.first = proofOf(from);
        if (!_staticOk(kind, from, to, amount, ref)) return false;
        if (kind >= Hashing.KIND_FREEZE) return _runGuard(st, kind, from, to, nonce);
        Acct storage f = acct[from];
        if (nonce != f.nonce) return false;
        Policy memory p = f.policy;
        uint256 balance = f.balance;
        if (kind == Hashing.KIND_TRANSFER || kind == Hashing.KIND_EXIT) {
            if (amount > balance || !Policies.spend(p, amount, nowTime())) return false;
            balance -= amount;
        } else if (kind == Hashing.KIND_POLICY) {
            Policies.change(p, amount, to, nowTime(), POLICY_DELAY);
        }

        _create(st, from);
        f.balance = balance;
        f.nonce += 1;
        f.policy = p;
        if (kind == Hashing.KIND_TRANSFER) {
            st.second = proofOf(to);
            _create(st, to);
            acct[to].balance += amount;
        } else if (kind == Hashing.KIND_EXIT) {
            supply -= amount;
            exited += amount;
            (st.payTo, st.payAmount) = (to, amount);
        }
        return true;
    }

    /// A guardian action: the guarded account is updated first, then the guardian.
    function _runGuard(Step memory st, uint8 kind, address guardian, address account, uint64 nonce)
        internal
        returns (bool)
    {
        Policy memory q = acct[account].policy;
        Policies.settle(q, nowTime());
        if (q.guardian != guardian || nonce != acct[guardian].nonce) return false;
        if (kind == Hashing.KIND_FREEZE) q.frozen = true;
        else if (kind == Hashing.KIND_UNFREEZE) q.frozen = false;
        else Policies.clearPending(q);
        st.first = proofOf(account);
        acct[account].policy = q;
        st.second = proofOf(guardian);
        _create(st, guardian);
        acct[guardian].nonce += 1;
        return true;
    }

    function _staticOk(uint8 kind, address from, address to, uint256 amount, bytes32 ref) internal pure returns (bool) {
        if (kind == Hashing.KIND_TRANSFER) return from != to && to != address(0) && amount != 0 && amount % 1e12 == 0;
        if (kind == Hashing.KIND_EXIT) return to != address(0) && amount >= 0.1 ether && amount % 1e12 == 0 && ref == 0;
        if (kind == Hashing.KIND_POLICY) return to != from && amount % 1e12 == 0 && ref == 0;
        return to != from && amount == 0 && ref == 0;
    }

    /// The inbox entry k: a deposit credited to the recipient its opening names, or a forced
    /// transaction, which takes effect if it is valid.
    function stepInbox(uint64 k) internal returns (Step memory st) {
        (address account, uint8 kind, uint8 inner,, address to, uint64 nonce, uint256 amount, bytes32 data) = gov.inbox(k);
        st.pre = current();
        if (kind == Hashing.KIND_DEPOSIT) {
            DepositOpening memory o = openings[k];
            _touch(o.recipient);
            st.body = TxBody(kind, address(0), o.recipient, amount, 0, 0, k, "", o.salt);
            st.txHash = Hashing.depositTxHash(k, o.recipient, o.salt);
            st.first = proofOf(o.recipient);
            _create(st, o.recipient);
            acct[o.recipient].balance += amount;
            supply += amount;
        } else {
            st.body = TxBody(kind, address(0), address(0), 0, 0, 0, k, "", 0);
            st.txHash = Hashing.inboxTxHash(k);
            _run(st, inner, account, to, amount, nonce, data);
        }
        st.post = current();
    }

    /// A deposit the sequencer voids: refunded to its depositor.
    function stepVoid(uint64 k) internal returns (Step memory st) {
        (address account,,,,,, uint256 amount,) = gov.inbox(k);
        st.pre = current();
        st.body = TxBody(Hashing.KIND_DEPOSIT, address(0), address(0), 0, 0, 0, k, "", 0);
        st.txHash = Hashing.inboxTxHash(k);
        exited += amount;
        (st.payTo, st.payAmount) = (account, amount);
        st.post = current();
    }

    /// A signed user transaction, which must be valid.
    function stepUser(uint8 kind, address from, address to, uint256 amount, bytes32 ref) internal returns (Step memory st) {
        uint64 nonce = acct[from].nonce;
        bytes memory text = txText(kind, from, to, amount, nonce, ref);
        st.body = TxBody(kind, from, to, amount, nonce, ref, 0, sign(from, text), 0);
        st.txHash = Hashing.userTxHash(text, st.body.signature);
        st.pre = current();
        require(_run(st, kind, from, to, amount, nonce, ref), "invalid transaction");
        st.post = current();
    }

    function stepTransfer(address from, address to, uint256 amount) internal returns (Step memory) {
        return stepUser(Hashing.KIND_TRANSFER, from, to, amount, 0);
    }

    function stepExit(address from, address to, uint256 amount) internal returns (Step memory) {
        return stepUser(Hashing.KIND_EXIT, from, to, amount, 0);
    }

    /// A transfer the sequencer applies whatever the rules say, as a dishonest one would.
    function stepTransferAnyway(address from, address to, uint256 amount) internal returns (Step memory st) {
        uint64 nonce = acct[from].nonce;
        bytes memory text = txText(Hashing.KIND_TRANSFER, from, to, amount, nonce, 0);
        st.body = TxBody(Hashing.KIND_TRANSFER, from, to, amount, nonce, 0, 0, sign(from, text), 0);
        st.txHash = Hashing.userTxHash(text, st.body.signature);
        st.pre = current();
        _touch(to);
        st.first = proofOf(from);
        acct[from].balance -= amount;
        acct[from].nonce += 1;
        st.second = proofOf(to);
        _create(st, to);
        acct[to].balance += amount;
        st.post = current();
    }

    /// An exit the sequencer applies whatever the rules say.
    function stepExitAnyway(address from, address to, uint256 amount) internal returns (Step memory st) {
        uint64 nonce = acct[from].nonce;
        bytes memory text = exitText(from, to, amount, nonce);
        st.body = TxBody(Hashing.KIND_EXIT, from, to, amount, nonce, 0, 0, sign(from, text), 0);
        st.txHash = Hashing.userTxHash(text, st.body.signature);
        st.pre = current();
        st.first = proofOf(from);
        acct[from].balance -= amount;
        acct[from].nonce += 1;
        supply -= amount;
        exited += amount;
        (st.payTo, st.payAmount) = (to, amount);
        st.post = current();
    }

    // Batches

    function build(Step[] memory steps) internal view returns (Built memory out) {
        uint256 n = steps.length;
        out.leaves = new bytes32[](n);
        PlainTransition[] memory plain = new PlainTransition[](n);
        uint64 inboxEnd = gov.headInboxEnd();
        for (uint256 i; i < n; ++i) {
            Step memory s = steps[i];
            out.leaves[i] = leafOf(s, i);
            TxBody memory b = s.body;
            plain[i] = PlainTransition(
                b.kind,
                b.from,
                b.to,
                b.amount,
                b.nonce,
                b.ref,
                b.inboxIndex,
                b.signature,
                b.salt,
                s.blind,
                s.post.accountsRoot,
                s.post.supply,
                s.post.exited,
                s.payTo,
                s.payAmount
            );
            if (b.kind == Hashing.KIND_DEPOSIT || b.kind == Hashing.KIND_FORCED) inboxEnd = b.inboxIndex + 1;
        }
        StateOpening memory last = steps[n - 1].post;
        uint64 index = gov.batchCount();
        out.salt = keccak256(abi.encodePacked("salt", index));
        out.plaintext = abi.encode(plain);
        out.sealedPayload = abi.encodePacked("sealed batch ", index);
        out.header = BatchHeader({
            index: index,
            prevState: digest(steps[0].pre),
            accountsRoot: last.accountsRoot,
            supply: last.supply,
            exited: last.exited,
            transitionsRoot: Hashing.transitionsRootOf(out.leaves),
            // forge-lint: disable-next-line(unsafe-typecast)
            txCount: uint32(n),
            inboxStart: gov.headInboxEnd(),
            inboxEnd: inboxEnd,
            time: nowTime(),
            dataHash: keccak256(out.sealedPayload),
            plaintextHash: keccak256(abi.encodePacked("EG.plain.v3", out.salt, out.plaintext))
        });
        out.signature = signHeader(out.header);
    }

    function leafOf(Step memory s, uint256 i) internal pure returns (bytes32) {
        return Hashing.transitionLeaf(
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32(i), s.txHash, digest(s.pre), digest(s.post), s.payTo, s.payAmount, s.blind
        );
    }

    /// Rebuild the leaves, header and signature after a test edits the steps.
    function rebuild(Built memory b, Step[] memory steps) internal view {
        for (uint256 i; i < steps.length; ++i) {
            b.leaves[i] = leafOf(steps[i], i);
        }
        StateOpening memory last = steps[steps.length - 1].post;
        b.header.accountsRoot = last.accountsRoot;
        b.header.supply = last.supply;
        b.header.exited = last.exited;
        b.header.transitionsRoot = Hashing.transitionsRootOf(b.leaves);
        b.signature = signHeader(b.header);
    }

    /// Signed by the operator the harness takes to be active.
    function signHeader(BatchHeader memory h) internal view returns (bytes memory) {
        return sign(active, Texts.batch(address(gov), h));
    }

    function submit(Built memory b) internal {
        gov.submitBatch(b.header, pk(active), b.signature, b.sealedPayload);
    }

    function opening(Built memory b, Step memory s, uint256 i) internal pure returns (Opening memory) {
        return Opening(
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32(i), s.txHash, digest(s.pre), digest(s.post), s.payTo, s.payAmount, s.blind, leafProof(b.leaves, i)
        );
    }

    function leafProof(bytes32[] memory leaves, uint256 index) internal pure returns (bytes32[] memory proof) {
        uint256 d = Hashing.treeDepth(leaves.length);
        uint256 width = uint256(1) << d;
        bytes32[] memory level = new bytes32[](width);
        for (uint256 i; i < leaves.length; ++i) {
            level[i] = leaves[i];
        }
        proof = new bytes32[](d);
        for (uint256 l; l < d; ++l) {
            proof[l] = level[index ^ 1];
            width >>= 1;
            for (uint256 i; i < width; ++i) {
                level[i] = keccak256(abi.encodePacked(level[2 * i], level[2 * i + 1]));
            }
            index >>= 1;
        }
    }

    /// Challenge transition i. The public key matters only for user transactions.
    function challenge(uint64 b, Built memory built, Step memory s, uint256 i) internal {
        Opening memory o = opening(built, s, i);
        bytes memory key = pk(s.body.from);
        vm.prank(challenger);
        gov.challengeTransition(b, o, s.pre, s.post, s.body, s.first, s.second, key);
    }

    function one(Step memory a) internal pure returns (Step[] memory s) {
        s = new Step[](1);
        s[0] = a;
    }

    function two(Step memory a, Step memory b) internal pure returns (Step[] memory s) {
        s = new Step[](2);
        (s[0], s[1]) = (a, b);
    }

    function three(Step memory a, Step memory b, Step memory c) internal pure returns (Step[] memory s) {
        s = new Step[](3);
        (s[0], s[1], s[2]) = (a, b, c);
    }

    // Watchers and readers

    function attestAs(address signer, uint64 b) internal {
        Batch memory bt = gov.getBatch(b);
        ops.attest(b, signer, pk(signer), sign(signer, Texts.attest(address(gov), signer, b, bt.postState, bt.dataHash)));
    }

    function alarm(address watcher, uint64 b, uint8 reason) internal {
        uint64 s = gov.alarmSeq(watcher);
        gov.raiseAlarm(watcher, b, reason, s, pk(watcher), sign(watcher, Texts.alarm(address(gov), watcher, b, reason, s)));
    }

    function quorumResume() internal {
        address[] memory ws = sortedWatchers();
        bytes[] memory pks = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        uint64 count = gov.freezeCount();
        for (uint256 i; i < 2; ++i) {
            pks[i] = pk(ws[i]);
            sigs[i] = sign(ws[i], Texts.resume(address(gov), ws[i], count));
        }
        gov.resume(ws, pks, sigs);
    }

    function quorumVeto(uint256 claimId) internal {
        address[] memory ws = sortedWatchers();
        bytes[] memory pks = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        for (uint256 i; i < 2; ++i) {
            pks[i] = pk(ws[i]);
            sigs[i] = sign(ws[i], Texts.veto(address(gov), ws[i], claimId));
        }
        gov.veto(claimId, ws, pks, sigs);
    }

    /// Bind alice's and bob's keys, deposit for both, batch the deposits, attest the batch and wait
    /// for it to be final.
    function fundedAndFinal(uint256 forAlice, uint256 forBob) internal returns (Built memory b) {
        gov.bindKey(alice);
        gov.bindKey(bob);
        uint64 a = depositAs(alice, forAlice);
        uint64 k = depositAs(bob, forBob);
        b = build(two(stepInbox(a), stepInbox(k)));
        submit(b);
        attestAs(w1, b.header.index);
        vm.warp(block.timestamp + 3600);
    }
}
