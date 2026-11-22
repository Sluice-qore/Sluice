// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Adjudicator} from "../src/Adjudicator.sol";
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
} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {Policies} from "../src/lib/Policies.sol";
import {Texts} from "../src/lib/Texts.sol";

/// Rebuilds every value in vectors/core-v5.json (written by packages/core) with the Solidity
/// libraries, replays the same policy arithmetic, runs the Adjudicator's data check on a whole
/// batch the library built, and checks that two fraud proofs the library built convince it.
/// Regenerate with `pnpm vectors`.
contract VectorsTest is Test {
    uint64 constant TIME = 1_795_000_000;
    uint64 constant DELAY = 86_400;

    string json;
    address rollup;
    address alice;
    address bob;
    address carol;
    address dave;
    Adjudicator adjudicator;

    function setUp() public {
        json = vm.readFile("../vectors/core-v5.json");
        rollup = vm.parseJsonAddress(json, ".rollup");
        alice = vm.parseJsonAddress(json, ".alice");
        bob = vm.parseJsonAddress(json, ".bob");
        carol = vm.parseJsonAddress(json, ".carol");
        dave = vm.parseJsonAddress(json, ".dave");
        adjudicator = new Adjudicator();
    }

    function accountsRoot(address a, bytes32 leaf, bytes32[] calldata siblings) external pure returns (bytes32) {
        return Hashing.accountsRoot(a, leaf, siblings);
    }

    function decode(bytes calldata data) external pure returns (PlainTransition[] memory) {
        return abi.decode(data, (PlainTransition[]));
    }

    function header() internal view returns (BatchHeader memory h) {
        h = BatchHeader({
            index: uint64(vm.parseJsonUint(json, ".batch.header.index")),
            prevState: vm.parseJsonBytes32(json, ".batch.header.prevState"),
            accountsRoot: vm.parseJsonBytes32(json, ".batch.header.accountsRoot"),
            supply: vm.parseJsonUint(json, ".batch.header.supply"),
            exited: vm.parseJsonUint(json, ".batch.header.exited"),
            transitionsRoot: vm.parseJsonBytes32(json, ".batch.header.transitionsRoot"),
            txCount: uint32(vm.parseJsonUint(json, ".batch.header.txCount")),
            inboxStart: uint64(vm.parseJsonUint(json, ".batch.header.inboxStart")),
            inboxEnd: uint64(vm.parseJsonUint(json, ".batch.header.inboxEnd")),
            time: uint64(vm.parseJsonUint(json, ".batch.header.time")),
            dataHash: vm.parseJsonBytes32(json, ".batch.header.dataHash"),
            plaintextHash: vm.parseJsonBytes32(json, ".batch.header.plaintextHash")
        });
    }

    function policyAt(string memory path) internal view returns (Policy memory p) {
        p.cap = vm.parseJsonUint(json, string.concat(path, ".cap"));
        p.allowance = vm.parseJsonUint(json, string.concat(path, ".allowance"));
        p.last = uint64(vm.parseJsonUint(json, string.concat(path, ".last")));
        p.guardian = vm.parseJsonAddress(json, string.concat(path, ".guardian"));
        p.frozen = vm.parseJsonBool(json, string.concat(path, ".frozen"));
        p.pending = vm.parseJsonBool(json, string.concat(path, ".pending"));
        p.pendingCap = vm.parseJsonUint(json, string.concat(path, ".pendingCap"));
        p.pendingGuardian = vm.parseJsonAddress(json, string.concat(path, ".pendingGuardian"));
        p.pendingAt = uint64(vm.parseJsonUint(json, string.concat(path, ".pendingAt")));
    }

    function stateAt(string memory path) internal view returns (StateOpening memory) {
        return StateOpening(
            vm.parseJsonBytes32(json, string.concat(path, ".accountsRoot")),
            vm.parseJsonUint(json, string.concat(path, ".supply")),
            vm.parseJsonUint(json, string.concat(path, ".exited"))
        );
    }

    function openingAt(string memory path) internal view returns (Opening memory) {
        return Opening(
            uint32(vm.parseJsonUint(json, string.concat(path, ".index"))),
            vm.parseJsonBytes32(json, string.concat(path, ".txHash")),
            vm.parseJsonBytes32(json, string.concat(path, ".preState")),
            vm.parseJsonBytes32(json, string.concat(path, ".postState")),
            vm.parseJsonAddress(json, string.concat(path, ".payTo")),
            vm.parseJsonUint(json, string.concat(path, ".payAmount")),
            vm.parseJsonBytes32(json, string.concat(path, ".blind")),
            vm.parseJsonBytes32Array(json, string.concat(path, ".proof"))
        );
    }

    function unusedProof() internal pure returns (AccountProof memory p) {
        p.siblings = new bytes32[](160);
    }

    function test_texts() public view {
        bytes32 ref = keccak256("invoice 7");
        assertEq(
            string(Texts.userTx(rollup, Hashing.KIND_TRANSFER, alice, bob, 1.5 ether, 7, ref)),
            vm.parseJsonString(json, ".texts.transfer")
        );
        assertEq(string(Texts.userTx(rollup, Hashing.KIND_EXIT, alice, dave, 2 ether, 8, 0)), vm.parseJsonString(json, ".texts.exit"));
        assertEq(
            string(Texts.userTx(rollup, Hashing.KIND_POLICY, alice, carol, 2 ether, 1, 0)), vm.parseJsonString(json, ".texts.policy")
        );
        assertEq(string(Texts.userTx(rollup, Hashing.KIND_FREEZE, carol, alice, 0, 0, 0)), vm.parseJsonString(json, ".texts.freeze"));
        assertEq(
            string(Texts.userTx(rollup, Hashing.KIND_UNFREEZE, carol, alice, 0, 1, 0)), vm.parseJsonString(json, ".texts.unfreeze")
        );
        assertEq(string(Texts.userTx(rollup, Hashing.KIND_CANCEL, carol, alice, 0, 2, 0)), vm.parseJsonString(json, ".texts.cancel"));
        assertEq(string(Texts.batch(rollup, header())), vm.parseJsonString(json, ".texts.batch"));
        bytes32 state = vm.parseJsonBytes32(json, ".hashes.state");
        assertEq(
            string(Texts.attest(rollup, bob, 12, state, keccak256("data"))), vm.parseJsonString(json, ".texts.attest")
        );
        assertEq(string(Texts.alarm(rollup, alice, 12, 2, 9)), vm.parseJsonString(json, ".texts.alarm"));
        assertEq(string(Texts.resume(rollup, bob, 3)), vm.parseJsonString(json, ".texts.resume"));
        assertEq(string(Texts.veto(rollup, carol, 17)), vm.parseJsonString(json, ".texts.veto"));
        assertEq(
            string(Texts.promiseText(rollup, carol, keccak256("tx"), bob, 1 ether, 7, 1_795_100_000)),
            vm.parseJsonString(json, ".texts.promise")
        );
        assertEq(string(Texts.takeover(rollup, bob, 3)), vm.parseJsonString(json, ".texts.takeover"));
        assertEq(string(Texts.demand(rollup, carol, 12, keccak256("data"))), vm.parseJsonString(json, ".texts.demand"));
    }

    function test_hashes() public view {
        bytes memory sig = vm.parseJsonBytes(json, ".signature");
        bytes32 saltA = vm.parseJsonBytes32(json, ".hashes.saltA");
        assertEq(keccak256("invoice 7"), vm.parseJsonBytes32(json, ".hashes.reference"));
        assertEq(Hashing.commitment(alice, saltA), vm.parseJsonBytes32(json, ".hashes.commitment"));
        assertEq(Hashing.inboxTxHash(4), vm.parseJsonBytes32(json, ".hashes.inboxTx"));
        assertEq(Hashing.depositTxHash(4, alice, saltA), vm.parseJsonBytes32(json, ".hashes.depositTx"));
        assertEq(
            Hashing.userTxHash(bytes(vm.parseJsonString(json, ".texts.transfer")), sig),
            vm.parseJsonBytes32(json, ".hashes.userTx")
        );
        Policy memory policed = policyAt(".hashes.policed");
        assertEq(Hashing.policyHash(policed), vm.parseJsonBytes32(json, ".hashes.policy"));
        assertEq(
            Hashing.accountLeaf(alice, 1 ether, 3, keccak256("blind 0"), Hashing.policyHash(policed)),
            vm.parseJsonBytes32(json, ".hashes.accountLeafAlice")
        );
        assertEq(vm.parseJsonBytes32(json, ".hashes.emptyLeaf"), bytes32(0));
        assertEq(Hashing.GENESIS, vm.parseJsonBytes32(json, ".hashes.genesis"));
        StateOpening memory s = stateAt(".hashes.stateOpening");
        assertEq(Hashing.state(s.accountsRoot, s.supply, s.exited), vm.parseJsonBytes32(json, ".hashes.state"));
    }

    function copy(Policy memory p) internal pure returns (Policy memory) {
        return Policy(p.cap, p.allowance, p.last, p.guardian, p.frozen, p.pending, p.pendingCap, p.pendingGuardian, p.pendingAt);
    }

    function check(uint256 i, Policy memory p, bool ok) internal view {
        string memory at = string.concat(".policySteps[", vm.toString(i), "]");
        assertEq(Hashing.policyHash(p), vm.parseJsonBytes32(json, string.concat(at, ".hash")));
        assertEq(ok, vm.parseJsonBool(json, string.concat(at, ".ok")));
    }

    /// A failed spend leaves the policy as it was; a working copy keeps Solidity's in-place update from leaking.
    function trySpend(Policy memory p, uint256 amount, uint64 now_) internal pure returns (Policy memory, bool) {
        Policy memory q = copy(p);
        return Policies.spend(q, amount, now_) ? (q, true) : (p, false);
    }

    /// The same sequence as write-vectors.ts.
    function test_policies() public view {
        Policy memory p;
        bool ok;
        Policies.setCap(p, 1.5 ether, 1000);
        check(0, p, true);
        (p, ok) = trySpend(p, 0.5 ether, 1000);
        check(1, p, ok);
        (p, ok) = trySpend(p, 1.3 ether, 1600);
        check(2, p, ok);
        (p, ok) = trySpend(p, 1.2 ether, 1600);
        check(3, p, ok);
        Policies.change(p, 3 ether, carol, 2000, DELAY);
        check(4, p, true);
        Policies.change(p, 4 ether, carol, 3000, DELAY);
        check(5, p, true);
        Policies.settle(p, 3000 + DELAY);
        check(6, p, true);
        p.frozen = true;
        check(7, p, true);
        (p, ok) = trySpend(p, 1, 3000 + DELAY + 10);
        check(8, p, ok);
        Policies.change(p, 0, address(0), 3000 + DELAY + 20, DELAY);
        check(9, p, true);
        Policies.settle(p, 3000 + 2 * DELAY + 20);
        check(10, p, true);
    }

    function test_accountTree() public view {
        bytes32 leaf = Hashing.accountLeaf(
            bob,
            vm.parseJsonUint(json, ".smt.bob.balance"),
            uint64(vm.parseJsonUint(json, ".smt.bob.nonce")),
            vm.parseJsonBytes32(json, ".smt.bob.blind"),
            0
        );
        bytes32[] memory siblings = vm.parseJsonBytes32Array(json, ".smt.bobSiblings");
        assertEq(this.accountsRoot(bob, leaf, siblings), vm.parseJsonBytes32(json, ".smt.root"));
    }

    /// The library's whole batch passes the Adjudicator's data check, and its payout leaves open.
    function test_batch() public view {
        BatchHeader memory h = header();
        bytes memory plaintext = vm.parseJsonBytes(json, ".batch.plaintext");
        bytes32 salt = vm.parseJsonBytes32(json, ".batch.salt");
        assertEq(keccak256(abi.encodePacked("EG.plain.v3", salt, plaintext)), h.plaintextHash);
        assertEq(h.prevState, Hashing.GENESIS);
        assertEq(h.supply + h.exited, 4 ether);
        assertEq(h.time, TIME);

        bytes32 postState = Hashing.state(h.accountsRoot, h.supply, h.exited);
        BatchView memory bv = BatchView(h.prevState, postState, h.transitionsRoot, h.txCount, h.inboxStart, h.inboxEnd, h.time);
        assertEq(adjudicator.checkData(rollup, bv, plaintext), Fraud.NONE);
        assertEq(Hashing.transitionsRootOf(vm.parseJsonBytes32Array(json, ".batch.leaves")), h.transitionsRoot);

        PlainTransition[] memory p = this.decode(plaintext);
        uint8[7] memory kinds = [
            Hashing.KIND_DEPOSIT,
            Hashing.KIND_DEPOSIT,
            Hashing.KIND_FORCED,
            Hashing.KIND_POLICY,
            Hashing.KIND_TRANSFER,
            Hashing.KIND_FREEZE,
            Hashing.KIND_EXIT
        ];
        assertEq(p.length, kinds.length);
        for (uint256 i; i < kinds.length; ++i) {
            assertEq(p[i].kind, kinds[i]);
        }
        assertEq(p[0].to, alice);
        assertEq(p[1].to, address(0));
        assertEq(p[4].ref, keccak256("invoice 7"));
        assertTrue(p[5].blind != 0);
        assertEq(p[5].blind, vm.parseJsonBytes32(json, ".batch.guardianBlind"));

        _opens(h, p, 1, ".batch.proofs.void", ".batch.payouts.void", Hashing.inboxTxHash(p[1].inboxIndex));
        bytes32 exitHash =
            Hashing.userTxHash(Texts.userTx(rollup, p[6].kind, p[6].from, p[6].to, p[6].amount, p[6].nonce, p[6].ref), p[6].signature);
        _opens(h, p, 6, ".batch.proofs.exit", ".batch.payouts.exit", exitHash);
    }

    function _opens(
        BatchHeader memory h,
        PlainTransition[] memory p,
        uint256 i,
        string memory proofPath,
        string memory payoutPath,
        bytes32 txHash
    ) internal view {
        bytes32 pre = Hashing.state(p[i - 1].accountsRoot, p[i - 1].supply, p[i - 1].exited);
        bytes32 post = Hashing.state(p[i].accountsRoot, p[i].supply, p[i].exited);
        Opening memory o = Opening(
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32(i), txHash, pre, post, p[i].payTo, p[i].payAmount, p[i].blind, vm.parseJsonBytes32Array(json, proofPath)
        );
        assertEq(adjudicator.openingRoot(o, h.txCount), h.transitionsRoot);
        assertEq(o.payTo, vm.parseJsonAddress(json, string.concat(payoutPath, ".to")));
        assertEq(o.payAmount, vm.parseJsonUint(json, string.concat(payoutPath, ".amount")));
    }

    function context(string memory lie, uint32 txCount, uint64 inboxEnd, InboxView memory entry)
        internal
        view
        returns (TransitionContext memory)
    {
        return TransitionContext({
            rollup: rollup,
            signingPrefix: bytes.concat("qorechain-msg-v1|", bytes(vm.parseJsonString(json, ".chainId")), "|"),
            batch: BatchView(
                Hashing.GENESIS,
                vm.parseJsonBytes32(json, string.concat(lie, ".postState")),
                vm.parseJsonBytes32(json, string.concat(lie, ".transitionsRoot")),
                txCount,
                4,
                inboxEnd,
                TIME
            ),
            entry: entry,
            senderKeyHash: 0,
            minExit: 0.1 ether,
            policyDelay: DELAY
        });
    }

    /// The library watcher's proof against a forced exit treated as a no-op.
    function test_fraud_forcedNoop() public view {
        string memory lie = ".fraud.forcedNoop";
        AccountProof memory first = AccountProof(
            vm.parseJsonAddress(json, string.concat(lie, ".first.account")),
            vm.parseJsonUint(json, string.concat(lie, ".first.balance")),
            uint64(vm.parseJsonUint(json, string.concat(lie, ".first.nonce"))),
            vm.parseJsonBytes32(json, string.concat(lie, ".first.blind")),
            policyAt(string.concat(lie, ".first.policy")),
            vm.parseJsonBytes32Array(json, string.concat(lie, ".first.siblings"))
        );
        TransitionContext memory ctx =
            context(lie, 2, 6, InboxView(Hashing.KIND_FORCED, Hashing.KIND_EXIT, alice, dave, 1 ether, 0, 0));
        uint64 index = uint64(vm.parseJsonUint(json, string.concat(lie, ".inboxIndex")));
        TxBody memory body = TxBody(Hashing.KIND_FORCED, address(0), address(0), 0, 0, 0, index, "", 0);
        (uint8 verdict,,) = adjudicator.checkTransition(
            ctx,
            openingAt(string.concat(lie, ".opening")),
            stateAt(string.concat(lie, ".pre")),
            stateAt(string.concat(lie, ".post")),
            body,
            first,
            unusedProof(),
            ""
        );
        assertEq(verdict, Fraud.WRONG_POST_STATE);
    }

    /// The library watcher's proof against a deposit credited to an account its commitment does not name.
    function test_fraud_badOpening() public view {
        string memory lie = ".fraud.badOpening";
        bytes32 saltA = vm.parseJsonBytes32(json, ".hashes.saltA");
        TransitionContext memory ctx = context(
            lie,
            1,
            5,
            InboxView(Hashing.KIND_DEPOSIT, 0, alice, address(0), 3 ether, 0, Hashing.commitment(alice, saltA))
        );
        TxBody memory body = TxBody(Hashing.KIND_DEPOSIT, address(0), bob, 0, 0, 0, 4, "", saltA);
        (uint8 verdict,,) = adjudicator.checkTransition(
            ctx,
            openingAt(string.concat(lie, ".opening")),
            stateAt(string.concat(lie, ".pre")),
            stateAt(string.concat(lie, ".post")),
            body,
            unusedProof(),
            unusedProof(),
            ""
        );
        assertEq(verdict, Fraud.INVALID_TX);
    }
}
