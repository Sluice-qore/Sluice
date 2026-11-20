// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Adjudicator} from "../../src/Adjudicator.sol";
import {ExitGovernor} from "../../src/ExitGovernor.sol";
import {AccountProof, Opening, PlainTransition, TxBody} from "../../src/Types.sol";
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
        uint256 exitTotal;
    }

    /// One transition with everything needed to submit or challenge it.
    struct Step {
        TxBody body;
        bytes32 txHash;
        bytes32 pre;
        bytes32 post;
        AccountProof first;
        AccountProof second;
    }

    struct Built {
        ExitGovernor.BatchHeader header;
        bytes32[] leaves;
        bytes32 salt;
        bytes plaintext;
        bytes sealedPayload;
        bytes signature;
    }

    address constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;
    string constant CHAIN_ID = "qorechain-diana";

    ExitGovernor gov;
    Adjudicator adjudicator;
    address seq = makeAddr("sequencer");
    address w1 = makeAddr("watcher1");
    address w2 = makeAddr("watcher2");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address challenger = makeAddr("challenger");

    address[] keys;
    mapping(address => Acct) acct;
    mapping(address => bool) known;

    function setUp() public virtual {
        vm.etch(VERIFY, address(new MockPqcVerify()).code);
        vm.etch(KEY_STATUS, address(new MockPqcKeyStatus()).code);
        address[7] memory actors = [seq, w1, w2, alice, bob, carol, challenger];
        for (uint256 i; i < actors.length; ++i) {
            _register(actors[i]);
            vm.deal(actors[i], 1_000 ether);
        }
        adjudicator = new Adjudicator();
        gov = new ExitGovernor{value: 10 ether}(config());
    }

    function config() internal view returns (ExitGovernor.Config memory c) {
        address[] memory ws = new address[](2);
        (ws[0], ws[1]) = w1 < w2 ? (w1, w2) : (w2, w1);
        c = ExitGovernor.Config({
            chainId: CHAIN_ID,
            sequencer: seq,
            watchers: ws,
            adjudicator: adjudicator,
            resumeQuorum: 2,
            challengePeriod: 3600,
            revealWindow: 1800,
            freezeDuration: 21600,
            burstBps: 200,
            refillBpsPerHour: 2000,
            minBond: 10 ether,
            minDeposit: 1 ether,
            maxTxsPerBatch: 32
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
            out[i] = Hashing.accountLeaf(keys[i], s.balance, s.nonce, s.exitTotal);
        }
    }

    function root() internal view returns (bytes32 r) {
        (r,) = SMT.compute(keys, _leaves(), address(0));
    }

    function proofOf(address a) internal view returns (AccountProof memory p) {
        (, bytes32[] memory sib) = SMT.compute(keys, _leaves(), a);
        Acct storage s = acct[a];
        p = AccountProof(a, s.balance, s.nonce, s.exitTotal, sib);
    }

    // Steps applied to the model

    function stepDeposit(uint64 depositIndex) internal returns (Step memory st) {
        (address to, uint256 amount) = gov.depositQueue(depositIndex);
        _touch(to);
        st.body = TxBody(Hashing.KIND_DEPOSIT, address(0), to, amount, 0, depositIndex, "");
        st.txHash = Hashing.depositTxHash(depositIndex, to, amount);
        st.pre = root();
        st.first = proofOf(to);
        acct[to].balance += amount;
        st.post = root();
    }

    function stepTransfer(address from, address to, uint256 amount) internal returns (Step memory st) {
        _touch(to);
        uint64 nonce = acct[from].nonce;
        bytes memory text = Texts.transfer(address(gov), from, to, amount, nonce);
        st.body = TxBody(Hashing.KIND_TRANSFER, from, to, amount, nonce, 0, sign(from, text));
        st.txHash = Hashing.userTxHash(text, st.body.signature);
        st.pre = root();
        st.first = proofOf(from);
        acct[from].balance -= amount;
        acct[from].nonce += 1;
        st.second = proofOf(to);
        acct[to].balance += amount;
        st.post = root();
    }

    function stepExit(address from, uint256 amount) internal returns (Step memory st) {
        uint64 nonce = acct[from].nonce;
        bytes memory text = Texts.exit(address(gov), from, amount, nonce);
        st.body = TxBody(Hashing.KIND_EXIT, from, address(0), amount, nonce, 0, sign(from, text));
        st.txHash = Hashing.userTxHash(text, st.body.signature);
        st.pre = root();
        st.first = proofOf(from);
        acct[from].balance -= amount;
        acct[from].nonce += 1;
        acct[from].exitTotal += amount;
        st.post = root();
    }

    // Batches

    function build(Step[] memory steps, uint64 depositsEnd) internal view returns (Built memory out) {
        uint256 n = steps.length;
        out.leaves = new bytes32[](n);
        PlainTransition[] memory plain = new PlainTransition[](n);
        for (uint256 i; i < n; ++i) {
            Step memory s = steps[i];
            out.leaves[i] = Hashing.transitionLeaf(uint32(i), s.txHash, s.pre, s.post);
            TxBody memory b = s.body;
            plain[i] =
                PlainTransition(b.kind, b.from, b.to, b.amount, b.nonce, b.depositIndex, b.signature, s.pre, s.post);
        }
        uint64 index = gov.batchCount();
        out.salt = keccak256(abi.encodePacked("salt", index));
        out.plaintext = abi.encode(plain);
        out.sealedPayload = abi.encodePacked("sealed batch ", index);
        out.header = ExitGovernor.BatchHeader({
            index: index,
            prevRoot: n == 0 ? root() : steps[0].pre,
            postRoot: n == 0 ? root() : steps[n - 1].post,
            transitionsRoot: Hashing.transitionsRootOf(out.leaves),
            txCount: uint32(n),
            depositsStart: gov.headDepositsEnd(),
            depositsEnd: depositsEnd,
            dataHash: keccak256(out.sealedPayload),
            plaintextHash: keccak256(abi.encodePacked("EG.plain.v1", out.salt, out.plaintext))
        });
        out.signature = signHeader(out.header);
    }

    function signHeader(ExitGovernor.BatchHeader memory h) internal view returns (bytes memory) {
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
        return sign(seq, Texts.batch(address(gov), f));
    }

    function submit(Built memory b) internal {
        gov.submitBatch(b.header, pk(seq), b.signature, b.sealedPayload);
    }

    function opening(Built memory b, Step memory s, uint256 i) internal pure returns (Opening memory) {
        return Opening(uint32(i), s.txHash, s.pre, s.post, leafProof(b.leaves, i));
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

    // Watchers

    function alarm(address watcher, uint64 b, uint8 reason) internal {
        uint64 s = gov.alarmSeq(watcher);
        gov.raiseAlarm(watcher, b, reason, s, pk(watcher), sign(watcher, Texts.alarm(address(gov), watcher, b, reason, s)));
    }

    function sortedWatchers() internal view returns (address[] memory ws) {
        ws = new address[](2);
        (ws[0], ws[1]) = w1 < w2 ? (w1, w2) : (w2, w1);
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
}
