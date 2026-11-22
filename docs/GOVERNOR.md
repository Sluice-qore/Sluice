# The governor library, and adding your own rule

Exit Governor is built from two parts you can reuse:

1. **The governor library** (`contracts/src/governor/`): post-quantum keys for accounts, and payouts that leave through a budget a watcher can freeze. Any contract on QoreChain that holds value for other people can inherit it. Nothing in it is specific to rollups.
2. **The rollup's rules**, enforced twice: by the TypeScript state machine that the sequencer and the watchtowers run, and by the `Adjudicator` that re-runs one transition on chain when someone claims a batch is wrong. The second half of this guide shows how to add a rule of your own.

## The library

### `PQKeys`: an account's ML-DSA-87 key, bound once

```solidity
abstract contract PQKeys {
    constructor(string memory chainId);
    function bindKey(address account) external;                 // anyone may call it
    function _bindIfNeeded(address account) internal;
    function _requireSigned(address account, bytes calldata pubkey, bytes calldata signature, bytes memory text) internal view;
    function _requireKey(address account, bytes calldata pubkey) internal view;
}
```

- **Binding.** `_bindIfNeeded(account)` asks the `pqcKeyStatus` precompile (`0x…0a02`) for the account's key in QoreChain's x/pqc registry. It accepts only an ML-DSA-87 key registered with a proven possession, and stores its hash. The binding never changes, so rotating the key in the registry later does not change who can sign here.
- **Checking.** `_requireSigned` checks that `pubkey` is the bound key, then calls `pqcVerify` (`0x…0a01`) over `"qorechain-msg-v1|<chain id>|" + text`. That is QoreChain message signing version 1: the bytes QoreX's `signArbitrary` signs. So a user signs your text in QoreX, sees it before approving, and your contract checks exactly those bytes.
- **Delegating.** `_requireKey` checks only the key, for a contract that hands the signature check to another contract, as `ExitGovernor` hands its checks to the `Adjudicator` to stay under the contract size limit.
- **Refusals.** An inactive precompile returns empty data, which reverts. It is never read as a verdict.

### `Governor`: payouts through a budget

```solidity
abstract contract Governor is PQKeys {
    constructor(string memory chainId, address[] memory watcherList, uint8 quorum,
                uint64 freezeFor, uint16 burst, uint16 refillPerHour, uint256 floor);

    // what your contract calls
    function _addToEscrow(uint256 amount) internal;
    function _queuePayout(address to, uint256 amount) internal returns (uint256 claimId);
    function _onAlarm(uint64 subject, uint8 reason) internal virtual;   // optional hook
    function _voidClaim(uint256 claimId) internal;                      // stop paying one claim
    function _isVoid(uint256 claimId) internal view virtual returns (bool); // optional hook

    // what anyone calls
    function processQueue(uint256 maxSteps) external returns (uint256 paidTotal);
    function withdrawOwed() external;
    function raiseAlarm(address watcher, uint64 subject, uint8 reason, uint64 seq, bytes calldata pubkey, bytes calldata signature) external;
    function resume(address[] calldata signers, bytes[] calldata pubkeys, bytes[] calldata signatures) external;
    function veto(uint256 claimId, address[] calldata signers, bytes[] calldata pubkeys, bytes[] calldata signatures) external;
    function budgetNow() external view returns (uint256 available, uint256 capacity, uint256 refillPerHour);
}
```

| Parameter | Meaning | Exit Governor's main deployment |
|---|---|---|
| `watcherList` | Who may freeze payouts. Each must have a registered ML-DSA-87 key; the constructor binds it | 2 watchers |
| `quorum` | How many watchers it takes to lift a freeze or drop a claim | 2 |
| `freezeFor` | How long one alarm freezes payouts, in seconds | 6 hours |
| `burst` | The most that can leave at once, in basis points of the escrow | 200 (2%) |
| `refillPerHour` | How fast that refills, in basis points of the escrow per hour | 2000 (20%) |
| `floor` | The budget treats the escrow as at least this much, so the last claims of a draining escrow still finish | 10 QOR |

What it guarantees:

- **Order.** Claims are paid in the order they were queued, partially if the budget is short. A claim keeps its place until it is paid in full. Places never go by fee.
- **Pace.** No more than the budget leaves, however many claims are queued. A drain that slips past every other check still leaves at 2% at once and 20% an hour, which is the time a watcher has to notice.
- **Freeze.** One watcher's signed alarm stops all payouts for `freezeFor`. Lifting it early, or dropping a queued claim while frozen, takes `quorum` watchers' signatures. A compromised watcher can stall payouts but cannot move or redirect them.
- **No blocking.** A recipient that refuses QOR is credited instead, to withdraw with `withdrawOwed`, and the queue moves on.
- **No admin key.** Nothing can change the parameters, the watchers or a queued payout's destination.

The texts the watchers sign for an alarm, a resume and a veto are in [SPEC.md section 16](../SPEC.md#16-watchers). `@exitgov/core` builds them (`alarmText`, `resumeText`, `vetoText`) and signs them (`signText`).

### Example: a vault

[`contracts/src/examples/GovernedVault.sol`](../contracts/src/examples/GovernedVault.sol) is the smallest useful Governor: a vault whose withdrawals need the owner's ML-DSA-87 signature and leave through the budget.

```solidity
contract GovernedVault is Governor {
    function deposit() external payable {
        _bindIfNeeded(msg.sender);            // the depositor's registered key, bound once
        balanceOf[msg.sender] += msg.value;
        _addToEscrow(msg.value);              // the budget is sized to the escrow
    }

    function withdraw(address account, address to, uint256 amount, uint64 nonce,
                      bytes calldata pubkey, bytes calldata signature) external returns (uint256 claimId) {
        if (nonce != nonceOf[account]) revert BadNonce(nonceOf[account]);
        if (amount == 0 || amount > balanceOf[account] || to == address(0)) revert BadAmount();
        _requireSigned(account, pubkey, signature, withdrawText(account, to, amount, nonce));
        nonceOf[account] = nonce + 1;
        balanceOf[account] -= amount;
        claimId = _queuePayout(to, amount);   // leaves through the budget, in order, unless frozen
    }
}
```

A stolen secp256k1 key cannot withdraw from it: the withdrawal needs the owner's ML-DSA-87 signature, which anyone may then relay. A withdrawal that does get through, because the post-quantum key was stolen too, leaves at the budget's pace, and one watcher can freeze it.

[`contracts/test/GovernedVault.t.sol`](../contracts/test/GovernedVault.t.sol) shows each guarantee: a withdrawal paid over four refills, a signature from the wrong key refused, a replay refused, a deposit without a registered key refused, a freeze that one watcher's signature cannot lift and two can, and a vetoed claim.

```bash
cd contracts && forge test --match-contract GovernedVaultTest
```

### Watching your contract

What a watcher checks is up to you; the library only gives it the power to freeze. For the vault, a watcher might alarm when `address(this).balance < escrow()`, or when one account withdraws more in an hour than it ever deposited. To raise one from TypeScript:

```ts
import { alarmText, signText } from "@exitgov/core";

const seq = await read(vault, "alarmSeq", [watcher]);              // the watcher's next sequence number
const text = alarmText(vault, watcher, subject, 1 /* INVARIANT */, seq);
const signature = signText(watcherKey, "qorechain-diana", text);    // ML-DSA-87
await write(vault, "raiseAlarm", [watcher, subject, 1, seq, publicKey, signature]);
```

`_onAlarm` lets the contract react too. `ExitGovernor` uses it to demand a batch's data when a watcher reports it unreadable (SPEC section 12).

A claim can also be undone by the contract itself, when what caused it turns out to be false. `_voidClaim` stops paying one claim at once; `_isVoid` lets the queue void a claim when it reaches it, for a cause that covers many claims. Either way the unpaid part stays in the escrow and the queue emits `ClaimVoided`. `ExitGovernor` voids the claim of a payout convicted as a lie, and, through `_isVoid`, every exit claim from batches a conviction dropped (SPEC sections 11 and 13).

## Adding your own rule to the rollup

A rule lives in two places that must agree:

- **`packages/core/src/state.ts`**, the state machine the sequencer runs to build batches and the watchtowers run to check them.
- **`contracts/src/Adjudicator.sol`**, which re-runs one transition on chain when someone claims it is wrong.

A rule only in the TypeScript is a convention: an honest sequencer follows it, but a dishonest one can break it and nothing on chain will say so. A rule only in the contract is a trap: an honest sequencer will include a transaction that breaks it, and lose its bond. The vectors (`vectors/core-v5.json`) are how you keep the two in step.

### Worked example: a minimum transfer

Say transfers must be at least 0.01 QOR, so nobody can fill batches with dust.

**1. Write it down.** Add the rule to the validity list in [SPEC.md section 8](../SPEC.md#validity). The spec is what both implementations answer to.

**2. The state machine.** In `staticReason` (`packages/core/src/state.ts`), the rules that need no state:

```ts
if (tx.kind === KIND_TRANSFER) {
  if (same(tx.from, tx.to)) return "a transfer to oneself";
  if (BigInt(tx.to) === 0n) return "a transfer to the zero address";
  if (tx.amount < 10_000n * UQOR) return "a transfer below 0.01 QOR";   // new
  if (tx.amount % UQOR !== 0n) return "the amount must be whole uqor";
  return null;
}
```

A rule that reads the account, such as a spending cap, goes in `RollupState.reason` instead, next to the nonce and balance checks.

The sequencer now drops such a transfer instead of including it. A watchtower replaying a batch that contains one (`checkBatch` in `fraud.ts`) now finds the transaction invalid, and answers with a fraud proof against that transition.

**3. The fraud proof.** In `_staticOk` (`contracts/src/Adjudicator.sol`), the same rule:

```solidity
if (x.kind == Hashing.KIND_TRANSFER) {
    return x.from != x.to && x.to != address(0) && x.amount >= 0.01 ether && x.amount % UQOR == 0;
}
```

`_execute` returns `INVALID_TX` when it fails, and a forced transfer that fails it becomes a no-op, with nothing more to write. The proof works like the existing ones: the challenger opens the transition against the batch's root, and the `Adjudicator` rebuilds the signed text, re-checks the ML-DSA-87 signature through `pqcVerify`, and returns `INVALID_TX`. The contract then rejects the batch and slashes the bond.

**4. Test both sides.**

- A Foundry test in the style of `contracts/test/ExitGovernor.t.sol`: build a batch with a 0.005 QOR transfer using the `Harness` helpers, submit it, challenge the transition, and expect the batch rejected with reason 1.
- A vitest case in `packages/core/test/core.test.ts`: the sequencer drops the transfer, and a batch that includes it anyway gets a `challengeTransition` verdict.
- Rewrite the vectors (`npx tsx packages/core/scripts/write-vectors.ts`) and run `forge test --match-contract VectorsTest`. It checks that the contract accepts what the library builds and convicts what the library flags.

**5. Deploy a new version.** The rules are code, and a deployed contract never changes; there is no admin key. A new rule is a new deployment that users move to.

### A rule that reads state: the spending cap

Version 3 added a larger rule this way: each account's spending cap, guardian and waiting change (SPEC section 6). It is worth reading as a second example, because it needed every part of the pattern:

- the arithmetic once in each language, `contracts/src/lib/Policies.sol` and `packages/core/src/policies.ts`, kept equal by eleven steps both replay from the vectors;
- new state, a policy in each account leaf, which every account proof then carries;
- new kinds (POLICY, FREEZE, UNFREEZE, CANCEL), as below;
- a clock, the batch time, because "per hour" needs one; the contract keeps it from running backwards or ahead of the chain.

`contracts/test/GuardedAccounts.t.sol` takes each refusal to the chain: a payment over the cap, a frozen account's payment, a stranger's freeze, and a guardian's freeze the sequencer ignored.

### A new kind of transaction

A new kind (a memo, a time-locked transfer, a vesting schedule) touches more places, in this order:

| Where | What to add |
|---|---|
| `SPEC.md` sections 5 to 9 | The kind's number, its signed text, its validity rules and its effect on the state |
| `contracts/src/lib/Hashing.sol` | The kind's constant, and `isUserKind` |
| `contracts/src/lib/Texts.sol` | The kind's name in `userTx`; every kind shares the one signed shape |
| `contracts/src/Types.sol` | New fields in `TxBody` and `PlainTransition`, if the kind needs them |
| `contracts/src/Adjudicator.sol` | Its rules in `_staticOk` and its effect in `_execute`; forced transactions then take it unchanged |
| `packages/core/src/` | The same, in `types.ts`, `texts.ts`, `hashing.ts`, `state.ts` (apply it) and `fraud.ts` |
| `packages/services/src/sequencer.ts` | Accepting it in `POST /tx` |
| `vectors/` and both test suites | As in step 4 above |

If the kind can pay out, record the payout in the transition leaf (`payTo`, `payAmount`), as exits do. Then `claimPayout`, payout receipts and the wrong-payout fraud proof (reason 9) work for it unchanged.
