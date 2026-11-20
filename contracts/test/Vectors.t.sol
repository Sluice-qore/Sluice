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
    StateOpening,
    TransitionContext,
    TxBody
} from "../src/Types.sol";
import {Hashing} from "../src/lib/Hashing.sol";
import {Texts} from "../src/lib/Texts.sol";

/// Rebuilds every value in vectors/core-v2.json (written by packages/core) with the Solidity
/// libraries, runs the Adjudicator's data check on a whole batch the library built, and checks
/// that a fraud proof the library built convinces it. Regenerate with `pnpm vectors`.
contract VectorsTest is Test {
    string json;
    address rollup;
    address alice;
    address bob;
    address carol;
    address dave;
    Adjudicator adjudicator;

    function setUp() public {
        json = vm.readFile("../vectors/core-v2.json");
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
            dataHash: vm.parseJsonBytes32(json, ".batch.header.dataHash"),
            plaintextHash: vm.parseJsonBytes32(json, ".batch.header.plaintextHash")
        });
    }

    function test_texts() public view {
        assertEq(string(Texts.transfer(rollup, alice, bob, 1.5 ether, 7)), vm.parseJsonString(json, ".texts.transfer"));
        assertEq(string(Texts.exit(rollup, alice, dave, 2 ether, 8)), vm.parseJsonString(json, ".texts.exit"));
        assertEq(string(Texts.batch(rollup, header())), vm.parseJsonString(json, ".texts.batch"));
        bytes32 state = vm.parseJsonBytes32(json, ".hashes.state");
        assertEq(
            string(Texts.attest(rollup, bob, 12, state, keccak256("data"))), vm.parseJsonString(json, ".texts.attest")
        );
        assertEq(string(Texts.alarm(rollup, alice, 12, 2, 9)), vm.parseJsonString(json, ".texts.alarm"));
        assertEq(string(Texts.resume(rollup, bob, 3)), vm.parseJsonString(json, ".texts.resume"));
        assertEq(string(Texts.veto(rollup, carol, 17)), vm.parseJsonString(json, ".texts.veto"));
    }

    function test_hashes() public view {
        bytes memory sig = vm.parseJsonBytes(json, ".signature");
        assertEq(Hashing.inboxTxHash(4), vm.parseJsonBytes32(json, ".hashes.inboxTx"));
        assertEq(
            Hashing.userTxHash(bytes(vm.parseJsonString(json, ".texts.transfer")), sig),
            vm.parseJsonBytes32(json, ".hashes.userTx")
        );
        assertEq(Hashing.accountLeaf(alice, 1 ether, 3), vm.parseJsonBytes32(json, ".hashes.accountLeafAlice"));
        assertEq(vm.parseJsonBytes32(json, ".hashes.emptyLeaf"), bytes32(0));
        assertEq(Hashing.GENESIS, vm.parseJsonBytes32(json, ".hashes.genesis"));
        assertEq(
            Hashing.state(
                vm.parseJsonBytes32(json, ".hashes.stateOpening.accountsRoot"),
                vm.parseJsonUint(json, ".hashes.stateOpening.supply"),
                vm.parseJsonUint(json, ".hashes.stateOpening.exited")
            ),
            vm.parseJsonBytes32(json, ".hashes.state")
        );
    }

    function test_accountTree() public view {
        bytes32 leaf = Hashing.accountLeaf(
            bob, vm.parseJsonUint(json, ".smt.bob.balance"), uint64(vm.parseJsonUint(json, ".smt.bob.nonce"))
        );
        bytes32[] memory siblings = vm.parseJsonBytes32Array(json, ".smt.bobSiblings");
        assertEq(this.accountsRoot(bob, leaf, siblings), vm.parseJsonBytes32(json, ".smt.root"));
    }

    /// The library's whole batch passes the Adjudicator's data check, and its payout leaf opens.
    function test_batch() public view {
        BatchHeader memory h = header();
        bytes memory plaintext = vm.parseJsonBytes(json, ".batch.plaintext");
        bytes32 salt = vm.parseJsonBytes32(json, ".batch.salt");
        assertEq(keccak256(abi.encodePacked("EG.plain.v2", salt, plaintext)), h.plaintextHash);
        assertEq(h.prevState, Hashing.GENESIS);
        assertEq(h.supply + h.exited, 3 ether);

        bytes32 postState = Hashing.state(h.accountsRoot, h.supply, h.exited);
        BatchView memory bv = BatchView(h.prevState, postState, h.transitionsRoot, h.txCount, h.inboxStart, h.inboxEnd);
        assertEq(adjudicator.checkData(rollup, bv, plaintext), Fraud.NONE);

        bytes32[] memory leaves = vm.parseJsonBytes32Array(json, ".batch.leaves");
        assertEq(Hashing.transitionsRootOf(leaves), h.transitionsRoot);

        PlainTransition[] memory p = this.decode(plaintext);
        assertEq(p.length, 4);
        assertEq(p[0].kind, Hashing.KIND_DEPOSIT);
        assertEq(p[1].kind, Hashing.KIND_FORCED_EXIT);
        assertEq(p[1].payTo, dave);
        assertEq(p[3].kind, Hashing.KIND_EXIT);
        bytes32 pre3 = Hashing.state(p[2].accountsRoot, p[2].supply, p[2].exited);
        bytes32 post3 = Hashing.state(p[3].accountsRoot, p[3].supply, p[3].exited);
        bytes32 tx3 = Hashing.userTxHash(Texts.exit(rollup, p[3].from, p[3].to, p[3].amount, p[3].nonce), p[3].signature);
        Opening memory o = Opening(
            3, tx3, pre3, post3, p[3].payTo, p[3].payAmount, vm.parseJsonBytes32Array(json, ".batch.proof3")
        );
        assertEq(adjudicator.openingRoot(o, h.txCount), h.transitionsRoot);
        assertEq(o.payTo, vm.parseJsonAddress(json, ".batch.payout3.to"));
        assertEq(o.payAmount, vm.parseJsonUint(json, ".batch.payout3.amount"));
    }

    /// The fraud proof the library's watcher built for a forced exit treated as a no-op.
    function test_fraudProof() public view {
        StateOpening memory pre = StateOpening(
            vm.parseJsonBytes32(json, ".fraud.pre.accountsRoot"),
            vm.parseJsonUint(json, ".fraud.pre.supply"),
            vm.parseJsonUint(json, ".fraud.pre.exited")
        );
        StateOpening memory post = StateOpening(
            vm.parseJsonBytes32(json, ".fraud.post.accountsRoot"),
            vm.parseJsonUint(json, ".fraud.post.supply"),
            vm.parseJsonUint(json, ".fraud.post.exited")
        );
        Opening memory o = Opening(
            uint32(vm.parseJsonUint(json, ".fraud.opening.index")),
            vm.parseJsonBytes32(json, ".fraud.opening.txHash"),
            vm.parseJsonBytes32(json, ".fraud.opening.preState"),
            vm.parseJsonBytes32(json, ".fraud.opening.postState"),
            vm.parseJsonAddress(json, ".fraud.opening.payTo"),
            vm.parseJsonUint(json, ".fraud.opening.payAmount"),
            vm.parseJsonBytes32Array(json, ".fraud.opening.proof")
        );
        AccountProof memory first = AccountProof(
            vm.parseJsonAddress(json, ".fraud.first.account"),
            vm.parseJsonUint(json, ".fraud.first.balance"),
            uint64(vm.parseJsonUint(json, ".fraud.first.nonce")),
            vm.parseJsonBytes32Array(json, ".fraud.first.siblings")
        );
        uint64 index = uint64(vm.parseJsonUint(json, ".fraud.inboxIndex"));
        TransitionContext memory ctx = TransitionContext({
            rollup: rollup,
            signingPrefix: bytes.concat("qorechain-msg-v1|", bytes(vm.parseJsonString(json, ".chainId")), "|"),
            batch: BatchView(
                Hashing.GENESIS,
                vm.parseJsonBytes32(json, ".fraud.postState"),
                vm.parseJsonBytes32(json, ".fraud.transitionsRoot"),
                2,
                4,
                6
            ),
            entry: InboxView(Hashing.KIND_FORCED_EXIT, alice, dave, 1 ether, 0),
            senderKeyHash: 0,
            minExit: 0.1 ether
        });
        TxBody memory body = TxBody(Hashing.KIND_FORCED_EXIT, alice, dave, 1 ether, 0, index, "");
        AccountProof memory unused = AccountProof(address(0), 0, 0, new bytes32[](160));
        assertEq(adjudicator.checkTransition(ctx, o, pre, post, body, first, unused, ""), Fraud.WRONG_POST_STATE);
    }
}
