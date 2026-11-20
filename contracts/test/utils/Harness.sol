// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Adjudicator} from "../../src/Adjudicator.sol";
import {ExitGovernor} from "../../src/ExitGovernor.sol";
import {
    AccountProof, BatchHeader, Opening, PlainTransition, StateOpening, TxBody
} from "../../src/Types.sol";
import {Hashing} from "../../src/lib/Hashing.sol";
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
    }

    /// One transition with everything needed to submit or challenge it.
    struct Step {
        TxBody body;
        bytes32 txHash;
        StateOpening pre;
        StateOpening post;
        address payTo;
        uint256 payAmount;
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

    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;
    string constant CHAIN_ID = "qorechain-diana";
    uint32 constant MAX_TXS = 4;

    ExitGovernor gov;
    Adjudicator adjudicator;
    address seq = makeAddr("sequencer");
    address w1 = makeAddr("watcher1");
    address w2 = makeAddr("watcher2");
    address auditor = makeAddr("auditor");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    /// A payout destination with no key and no account in the rollup.
    address dave = makeAddr("dave");
    address challenger = makeAddr("challenger");

    address[] keys;
    mapping(address => Acct) acct;
    mapping(address => bool) known;
    uint256 supply;
    uint256 exited;

    function setUp() public virtual {
        vm.etch(VERIFY, address(new MockPqcVerify()).code);
        vm.etch(KEY_STATUS, address(new MockPqcKeyStatus()).code);
        address[8] memory actors = [seq, w1, w2, auditor, alice, bob, carol, challenger];
        for (uint256 i; i < actors.length; ++i) {
            _register(actors[i]);
            vm.deal(actors[i], 1_000 ether);
        }
        adjudicator = new Adjudicator();
        gov = new ExitGovernor{value: 10 ether}(config());
    }

    function config() internal view returns (ExitGovernor.Config memory c) {
        c = ExitGovernor.Config({
            chainId: CHAIN_ID,
            sequencer: seq,
            watchers: sortedWatchers(),
            auditor: auditor,
            adjudicator: adjudicator,
            resumeQuorum: 2,
            challengePeriod: 3600,
            slowPeriod: 86400,
            revealWindow: 1800,
            freezeDuration: 21600,
            inclusionDelay: 600,
            hatchDelay: 7200,
            burstBps: 200,
            refillBpsPerHour: 2000,
            budgetFloor: 10 ether,
            minBond: 10 ether,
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

    // Inbox

    function depositAs(address who, uint256 amount) internal returns (uint64 index) {
        index = uint64(gov.inboxLength());
        vm.prank(who);
        gov.deposit{value: amount}();
    }

    function exitText(address from, address to, uint256 amount, uint64 nonce) internal view returns (bytes memory) {
        return Texts.exit(address(gov), from, to, amount, nonce);
    }

    function forceExitAs(address from, address to, uint256 amount, uint64 nonce) internal returns (uint64 index) {
        index = uint64(gov.inboxLength());
        gov.forceExit(from, to, amount, nonce, pk(from), sign(from, exitText(from, to, amount, nonce)));
    }

    // Model state

    function _touch(address a) internal {
        if (!known[a]) {
            known[a] = true;
            keys.push(a);
        }
    }

    function _leaves() internal view returns (bytes32[] memory out) {
        out = new bytes32[](keys.length);
        for (uint256 i; i < keys.length; ++i) {
            Acct storage s = acct[keys[i]];
            out[i] = Hashing.accountLeaf(keys[i], s.balance, s.nonce);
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
        p = AccountProof(a, s.balance, s.nonce, sib);
    }

    // Steps applied to the model

    function stepInbox(uint64 k) internal returns (Step memory st) {
        (address account, uint8 kind,, address to, uint64 nonce, uint256 amount) = gov.inbox(k);
        _touch(account);
        st.txHash = Hashing.inboxTxHash(k);
        st.pre = current();
        st.first = proofOf(account);
        if (kind == Hashing.KIND_DEPOSIT) {
            st.body = TxBody(kind, address(0), account, amount, 0, k, "");
            acct[account].balance += amount;
            supply += amount;
        } else {
            st.body = TxBody(kind, account, to, amount, nonce, k, "");
            Acct storage s = acct[account];
            if (s.nonce == nonce && amount <= s.balance) {
                s.balance -= amount;
                s.nonce += 1;
                supply -= amount;
                exited += amount;
                (st.payTo, st.payAmount) = (to, amount);
            }
        }
        st.post = current();
    }

    function stepTransfer(address from, address to, uint256 amount) internal returns (Step memory st) {
        _touch(to);
        uint64 nonce = acct[from].nonce;
        bytes memory text = Texts.transfer(address(gov), from, to, amount, nonce);
        st.body = TxBody(Hashing.KIND_TRANSFER, from, to, amount, nonce, 0, sign(from, text));
        st.txHash = Hashing.userTxHash(text, st.body.signature);
        st.pre = current();
        st.first = proofOf(from);
        acct[from].balance -= amount;
        acct[from].nonce += 1;
        st.second = proofOf(to);
        acct[to].balance += amount;
        st.post = current();
    }

    function stepExit(address from, address to, uint256 amount) internal returns (Step memory st) {
        uint64 nonce = acct[from].nonce;
        bytes memory text = exitText(from, to, amount, nonce);
        st.body = TxBody(Hashing.KIND_EXIT, from, to, amount, nonce, 0, sign(from, text));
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
                b.inboxIndex,
                b.signature,
                s.post.accountsRoot,
                s.post.supply,
                s.post.exited,
                s.payTo,
                s.payAmount
            );
            if (b.kind == Hashing.KIND_DEPOSIT || b.kind == Hashing.KIND_FORCED_EXIT) inboxEnd = b.inboxIndex + 1;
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
            dataHash: keccak256(out.sealedPayload),
            plaintextHash: keccak256(abi.encodePacked("EG.plain.v2", out.salt, out.plaintext))
        });
        out.signature = signHeader(out.header);
    }

    function leafOf(Step memory s, uint256 i) internal pure returns (bytes32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return Hashing.transitionLeaf(uint32(i), s.txHash, digest(s.pre), digest(s.post), s.payTo, s.payAmount);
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

    function signHeader(BatchHeader memory h) internal view returns (bytes memory) {
        return sign(seq, Texts.batch(address(gov), h));
    }

    function submit(Built memory b) internal {
        gov.submitBatch(b.header, pk(seq), b.signature, b.sealedPayload);
    }

    function opening(Built memory b, Step memory s, uint256 i) internal pure returns (Opening memory) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return Opening(uint32(i), s.txHash, digest(s.pre), digest(s.post), s.payTo, s.payAmount, leafProof(b.leaves, i));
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

    /// Challenge transition i. The public key matters only for transfers and exits.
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

    // Watchers and the auditor

    function attestAs(address signer, uint64 b) internal {
        ExitGovernor.Batch memory bt = gov.getBatch(b);
        gov.attest(b, signer, pk(signer), sign(signer, Texts.attest(address(gov), signer, b, bt.postState, bt.dataHash)));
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

    /// Deposit for alice and bob, batch both, attest the batch and wait for it to be final.
    function fundedAndFinal(uint256 forAlice, uint256 forBob) internal returns (Built memory b) {
        uint64 a = depositAs(alice, forAlice);
        uint64 k = depositAs(bob, forBob);
        b = build(two(stepInbox(a), stepInbox(k)));
        submit(b);
        attestAs(w1, b.header.index);
        vm.warp(block.timestamp + 3600);
    }
}
