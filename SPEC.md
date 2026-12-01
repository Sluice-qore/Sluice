# Exit Governor: protocol specification, version 7

Status: draft, 1 Dec 2026. The contracts (`contracts/src`) and the TypeScript library (`packages/core`) both implement this file. Shared test vectors in `vectors/` keep them from drifting. Version 6 is specified in [SPEC-v6.md](SPEC-v6.md), version 5 in [SPEC-v5.md](SPEC-v5.md), version 4 in [SPEC-v4.md](SPEC-v4.md), version 3 in [SPEC-v3.md](SPEC-v3.md), version 2 in [SPEC-v2.md](SPEC-v2.md) and version 1 in [SPEC-v1.md](SPEC-v1.md).

## 1. What it is

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react, whose ledger the public cannot read, and whose accounts a stolen key cannot empty. Execution happens off chain. An EVM contract on QoreChain, `ExitGovernor`, holds the escrow and settles batches. It hands fraud checks to a stateless `Adjudicator` contract, and creates three more: `Operators`, which holds the operators' bonds and decides takeovers; `PromiseCourt`, which settles promise disputes; and `Hatch`, which closes the rollup and carries its accounts out.

- It accepts a batch only with a valid ML-DSA-87 signature from the active sequencer, and only if the batch's totals balance against the deposits the contract counted itself.
- It settles only a batch that is final and that a bonded operator other than its signer vouched for. A vouched batch is final after an hour; one nobody vouched for waits a day, and is never settled.
- It lets anyone prove a wrong batch: before it is settled, which drops it, or after, which convicts it.
- It pays an exit only from a settled batch, so every QOR that leaves has two bonds behind it, and a vouch holds its bond for a day.
- It repairs what a convicted batch did. A payout that lied is voided and the right one paid; a batch that lied about the state closes the rollup at the batch before it, and everyone leaves with their balances there. A lie convicted after the rollup closed moves it back.
- It pays exits to any address, first come, first served, through a budget sized to the escrow. A claim shows the destination and the amount, never the account that paid.
- It lets watchers freeze payouts with ML-DSA-87-signed alarms.
- It lets users force any signed transaction past a sequencer that ignores them. If the sequencer stops, a bonded watcher takes its place and the rollup carries on; if every operator stops, everyone leaves through an escape hatch.
- It enforces each account's own rules: a spending cap per hour, a guardian who can freeze the account, and a delay on loosening either.
- It accepts deposits whose recipient only the operators and the named readers can read, and lets a reader force out data it was not given. It takes deposits only as far as the operators' bonds can cover them.
- It puts a stake behind every duty: a sequencer's bond, sized to the escrow it guards, answers for its batches even after they are final; a voucher's bond answers for what it vouched for; a silent sequencer pays the operator that replaces it; and a closed rollup pays whoever carries its accounts out.
- It pays from a sequencer's bond when that sequencer breaks a signed promise to include a payment.

There is no admin key. Every parameter is fixed at deployment.

### Changes from version 6

A review of version 6 found three ways a lie could outlast the people watching for it, each reproduced by a test against the version 6 code. Version 7 closes them.

| Area | Version 6 | Version 7 |
|---|---|---|
| When the hatch opens because every operator stopped | At the newest final batch, vouched for or not. A sequencer lying alone could make its lie the hatch state, and exit with what it minted | At the newest vouched batch: the batches nobody vouched for are dropped first, unpunished, and the deposits they took are refunded (section 15) |
| A lie in a final batch nobody vouched for | Convicted, which closes the rollup at the batch before it. A liar could convict a later decoy of its own and lock in an earlier lie | Rejected, as before finality: nothing was paid from it. Only a settled batch, final and vouched for, is convicted (sections 10, 11) |
| A state lie found after the hatch opened | Stands | Convicted: the hatch moves back to the batch before it, and hatch exits taken from the lying state are voided (sections 11, 15) |
| Claiming a payout once the hatch is open | From any final batch | From a settled batch only, as before the hatch (section 13) |
| A voucher's bond | Free to leave once every batch it vouched for is final, an hour after the vouch | Held for `slowPeriod` after the operator's last signature or vouch (section 17) |
| Receipts | Valid for a final batch | Valid for a settled batch (section 18) |

### Changes from version 5 to version 6

| Area | Version 5 | Version 6 |
|---|---|---|
| Claiming a payout | From any final batch | From a final batch a bonded operator vouched for, or from any final batch once the hatch is open (section 13) |
| A convicted payout | Stays claimable until the watchers veto it; the right destination is never paid | Its claim is voided, what it already paid is made good from the reserve, and the right payout is queued (section 11) |
| A convicted state | The watchers keep payouts frozen for good | The batch and every later one are dropped, their unpaid claims voided, and the rollup closes at the batch before it (sections 11, 15) |
| Deposits | Any amount, which can lift the minimum bond past every operator's bond | Only as far as the second-largest operator bond covers (section 17) |
| Slashed bonds | Half into the escrow | Half into a reserve outside the escrow, which pays for repairs (section 11) |
| The hatch | Inside `ExitGovernor` | In a `Hatch` contract the governor creates (section 15) |

### Changes from version 4 to version 5

| Area | Version 4 | Version 5 |
|---|---|---|
| Bonds and takeovers | Inside `ExitGovernor` | In an `Operators` contract the governor creates (section 17) |
| Vouching | Free, by a watcher or the auditor | Only by a bonded operator, whose bond is slashed with the signer's if the batch is proven wrong (section 10) |
| A wrong batch that is final | Stands; nobody is punished | Can still be proven wrong: it stays, but its signer's and voucher's bonds are slashed and payouts freeze (section 11) |
| Silence | Free | The replaced sequencer pays a fine to the operator that replaced it (section 17) |
| Minimum bond | A fixed amount | The larger of a floor and a share of the escrow (section 17) |
| The auditor | One account that reads everything | Any number of readers. A reader that cannot open a batch can demand its data (sections 2, 12) |
| The hatch | Exits queued by anyone, unpaid | The last sequencer's bond pays a reward for each exit or refund queued (section 15) |
| Batch size | 16 transactions | 32 |

### Changes from version 3 to version 4

| Area | Version 3 | Version 4 |
|---|---|---|
| Sequencer | One account, fixed at deployment | One active operator at a time. The first sequencer and every watcher are operators, and a bonded one takes over when the active one goes silent or loses its bond (section 17) |
| Bond | One, for the sequencer, never withdrawn | One for each operator. A replaced operator withdraws its bond once its batches are final and no claim on its promises is open |
| Batches | Signed by the sequencer | Signed by the active operator, which the batch records; a fraud proof slashes that operator's bond |
| Promises | `exitgov:promise:v1` | `exitgov:promise:v2`, naming the operator whose bond backs it (section 14) |
| Sealing | To the watchers and the auditor | To every operator and the auditor, so any operator can follow the rollup and take it over |

### Changes from version 2 to version 3

| Area | Version 2 | Version 3 |
|---|---|---|
| Account leaf | Balance and nonce | Balance, nonce, a blinding value and the account's policy |
| Accounts | Any key holder can spend everything | A spending cap, a guardian who can freeze, and a delay on loosening either (section 6) |
| Deposits | Credit the sender, in public | Credit a recipient named only by a commitment, whose opening is sealed to the operators (section 7) |
| Forcing | Exits only | Any signed transaction |
| Batches | No clock | A batch time, which caps and delays use |
| Transfers | No reference | A signed reference, so a payment can be proven against a request (section 18) |
| Promises | None | A signed promise to include a transfer, paid from the bond if broken (section 14) |

## 2. Actors

| Actor | Identity | Can do |
|---|---|---|
| User | A QoreChain account (20-byte address) with an ML-DSA-87 key registered on chain with proof of possession | Deposit, sign transfers, exits and policy changes, force any of them |
| Guardian | Any account a user names in its policy | Sign a freeze, an unfreeze, or the cancellation of a pending change for that user. It cannot spend the user's balance |
| Operator | The first sequencer and every watcher, each with registered ML-DSA-87 and ML-KEM-1024 keys and its own bond in the contract | One operator is the active sequencer at a time. It signs batches and promises; anyone may relay its signed batch. Another operator may sign a takeover when the active one is silent or unbonded (section 17) |
| Sequencer | The active operator | As above. At deployment, the account the deployment names |
| Watcher | A fixed set of accounts with registered keys, each also an operator | Sign alarms (freeze), resumes and vetoes, and, while bonded, attestations. Anyone may relay them. Nobody attests a batch it signed (section 10) |
| Reader | Any number of accounts named at deployment, each with a registered ML-DSA-87 key and a published ML-KEM-1024 key | Reads the sealed batch data and deposits, and demands the data of a batch it cannot open (section 12). It cannot vouch, freeze or move funds. With the operators, the readers are who can build exit proofs if the rollup closes (section 15) |
| Challenger | Anyone | Send a fraud proof. Gets half of the slashed bond |
| Relayer | Anyone | Relay any signed message, claim any final payout, pay the queue, claim or answer a promise |

## 3. Units and text formats

- Amounts are in wei of native QOR (18 decimals on the EVM lane). Every rollup amount must be a whole multiple of 10^12 wei (1 uqor).
- Times are unix seconds.
- In signed texts: addresses are `0x` plus 40 lowercase hex digits; 32-byte values are `0x` plus 64 lowercase hex digits; integers are decimal with no leading zeros (`0` for zero).
- Texts use `\n` (0x0a) between lines and have no trailing newline.

## 4. Signatures

Every signature in the system uses QoreChain's message signing v1, the format QoreX's `signArbitrary` and QoreSign's `signMessage` produce:

```
signed bytes = UTF-8("qorechain-msg-v1|" + CHAIN_ID + "|") || data
signature    = ML-DSA-87 (FIPS 204, pure, empty context) over the signed bytes
```

`CHAIN_ID` is the Cosmos chain id, `qorechain-diana` on testnet, stored in the contract at deployment. Every `data` below starts with `exitgov:`, so it never collides with QoreChain's reserved prefixes, and names the contract address, so a signature for one deployment never verifies on another.

The contract verifies with the `pqcVerify` precompile (`0x…0a01`). A call that returns anything other than exactly 32 bytes reverts. An inactive precompile returns success with empty data, and that must never count as either "valid" or "invalid".

### Key binding

The contract keeps `keyHash[account] = keccak256(pubkey)`. It snapshots the key the first time it binds the account, from the `pqcKeyStatus` precompile (`0x…0a02`). Binding requires `registered == true`, `algorithmId == 1` (ML-DSA-87), `possessionProven == true` and a 2,592-byte key. A binding never changes. Whoever needs a signature checked passes the public key in calldata, and the contract checks it against the bound hash.

Binding happens in the constructor (the first sequencer, every watcher and every reader), in `forceTx` (the signer), and in `bindKey(account)`, which anyone may call for any account. A deposit binds nobody, since that would name its recipient.

## 5. Rollup state

Accounts live in a sparse Merkle tree of depth 160, keyed by the account address.

```
accountLeaf(account) = 0x00…00                     if balance == 0, nonce == 0 and policyHash == 0
                     = keccak256(abi.encodePacked("EG.acct.v3", address account, uint256 balance, uint64 nonce, bytes32 blind, bytes32 policyHash))
H(a, b)              = 0x00…00 if a == 0 and b == 0, else keccak256(a || b)
```

To compute the accounts root from a leaf and 160 siblings (`siblings[0]` is next to the leaf), start with `node = leaf`. For each level `l` from 0 to 159, let `bit = (uint160(account) >> l) & 1`. If `bit == 0`, set `node = H(node, siblings[l])`; otherwise `node = H(siblings[l], node)`. The empty tree has root `0x00…00`.

**Blinding.** `blind` is a random 32-byte value the sequencer picks when the account's leaf is first created, and never changes. It is known to the account (through the services, section 19) and to the operators (through the batch data). It keeps a proof's sibling hashes from being tested against guessed balances. The transition that creates a leaf records its `blind` (section 9).

The rollup state is the accounts root together with two totals:

- `supply`: the sum of all balances;
- `exited`: the total ever sent out of the rollup, by exits and by refunded deposits.

```
state(accountsRoot, supply, exited) = keccak256(abi.encodePacked("EG.state.v3", bytes32 accountsRoot, uint256 supply, uint256 exited))
GENESIS = state(0x00…00, 0, 0)
```

Every valid transition keeps `supply + exited` equal to the total deposited so far. Section 9 shows how the contract checks that.

## 6. Policies

An account's policy:

| Field | Type | Meaning |
|---|---|---|
| `cap` | uint256 | The most that may leave the account per hour, by transfers and exits together. 0 means no cap |
| `allowance` | uint256 | What may leave right now. 0 when `cap == 0` |
| `last` | uint64 | When `allowance` was last refilled. 0 when `cap == 0` |
| `guardian` | address | The account that may freeze this one. 0 means none |
| `frozen` | bool | No transfer or exit may leave the account |
| `pending` | bool | A change is waiting |
| `pendingCap`, `pendingGuardian` | uint256, address | The waiting change |
| `pendingAt` | uint64 | When it takes effect |

```
policyHash = 0x00…00   for the default policy (every field zero or false)
           = keccak256(abi.encodePacked("EG.policy.v3", uint256 cap, uint256 allowance, uint64 last, address guardian,
                                        bool frozen, bool pending, uint256 pendingCap, address pendingGuardian, uint64 pendingAt))
```

Policies use the batch's time `now` (section 9). Three operations, in this order where they apply:

- **settle:** if `pending` and `now >= pendingAt`, apply the waiting change as of the time it took effect: `setCap(pendingCap)` at time `pendingAt`, `guardian = pendingGuardian`, `frozen = false`, and clear the pending fields. A raised cap does not hand out its new allowance at once: the allowance refills toward it from `pendingAt`.
- **refill:** if `cap != 0`, `allowance = min(cap, allowance + cap * (now - last) / 3600)` and `last = now`.
- **setCap(c):** refill; then if `c == 0`, set `cap`, `allowance` and `last` to 0; else if `cap == 0`, set `cap = c`, `allowance = c`, `last = now`; else set `cap = c` and `allowance = min(allowance, c)`.

**Spending** `amount` from an account: settle; the account must not be frozen; if `cap != 0`, refill, and `amount` must be at most `allowance`, which then drops by `amount`.

**A POLICY transaction** names a new cap `c` and a new guardian `g`, with `g != from`. After settling, the change is immediate if it only tightens:

```
tightens = !frozen and (cap == 0 or (c != 0 and c <= cap)) and (guardian == 0 or g == guardian)
```

Then `setCap(c)`, `guardian = g`, and any waiting change is cleared. Otherwise the change waits: `pending = true`, `pendingCap = c`, `pendingGuardian = g`, `pendingAt = now + policyDelay`, replacing any change already waiting. So setting a first cap, lowering the cap and adding a first guardian are immediate; raising or removing the cap, changing or removing the guardian, and anything the owner does while frozen wait `policyDelay`. A waiting change also unfreezes the account when it takes effect. That is the owner's way out if the guardian disappears.

**The guardian** may, after settling, freeze the account (`frozen = true`), unfreeze it, or cancel the waiting change. It cannot spend, and it cannot change the cap.

## 7. The inbox

The contract appends two kinds of entry to one inbox. Each records the time it was queued.

| Kind | Code | Queued by | Fields |
|---|---|---|---|
| DEPOSIT | 1 | `deposit(commitment, sealedOpening)`, payable, by anyone. `msg.value >= minDeposit`, a multiple of 10^12, and at most `depositRoom()` (section 17) | `depositor`, `amount`, `commitment` |
| FORCED | 4 | `forceTx(kind, from, to, amount, nonce, ref, pubkey, signature)`, by anyone. `kind` is a user transaction kind (2, 3 or 5 to 8), and the signature is `from`'s ML-DSA-87 signature over that kind's text (section 8), checked on chain. Every other rule is checked when a batch applies it | `from`, `kind`, `to`, `amount`, `nonce`, `ref` |

**A deposit** names its recipient only by a commitment:

```
commitment = keccak256(abi.encodePacked("EG.cm.v3", address recipient, bytes32 salt))
```

The depositor seals `abi.encode(address recipient, bytes32 salt)` with QoreSeal (ML-KEM-1024, `mlkem` mode) to every operator and every reader, with purpose `exitgov-deposit:<contract>`, and passes it as `sealedOpening`. The contract emits it and stores only the commitment. The public sees who deposited how much, not for whom. The recipient may be the depositor or anyone else.

**A forced transaction** is the same signed transaction a user sends to the sequencer. If the sequencer ignores it, the user, a guardian, a watchtower or anyone else holding it can queue it on chain. The nonce stops it from running twice.

Batches consume the inbox in order (section 9).

## 8. Transactions

| Kind | Code | Signed by | Effect |
|---|---|---|---|
| DEPOSIT | 1 | nobody (an inbox entry) | Credit: `recipient.balance += amount`, `supply += amount`. Or void: a payout of `amount` to the depositor, `exited += amount` |
| TRANSFER | 2 | `from` | Spend `amount` from `from` (section 6), `from.nonce += 1`, `to.balance += amount` |
| EXIT | 3 | `from` | Spend `amount` from `from`, `from.nonce += 1`, `supply -= amount`, `exited += amount`, payout of `amount` to `to` |
| FORCED | 4 | its signer, when queued | If the transaction it carries is valid now: that transaction's effect. Otherwise nothing changes and there is no payout |
| POLICY | 5 | `from` | `from.nonce += 1`, and the policy change of section 6, with `c = amount` and `g = to` |
| FREEZE | 6 | `from`, the guardian | `from.nonce += 1`; `to` is frozen |
| UNFREEZE | 7 | `from`, the guardian | `from.nonce += 1`; `to` is unfrozen |
| CANCEL | 8 | `from`, the guardian | `from.nonce += 1`; `to`'s waiting change is cleared |

**Deposits.** The sequencer opens the sealed opening and credits the recipient. If it cannot, because the opening does not decrypt, does not match the commitment or names the zero address, it voids the deposit, and the depositor gets the amount back through the payout queue. The sequencer may void any deposit; that returns the money and so is no theft, and a sequencer that voided deposits to censor them would be plain to see.

Signed data, one shape for every user transaction:

```
exitgov:tx:v3
rollup:<contract>
kind:<transfer | exit | policy | freeze | unfreeze | cancel>
from:<address>
to:<address>
amount:<wei>
nonce:<n>
ref:<bytes32>
```

For POLICY, `to` is the new guardian and `amount` the new cap. For FREEZE, UNFREEZE and CANCEL, `to` is the guarded account and `amount` is 0. `ref` is the payment's reference (section 18) for a TRANSFER, and `0x00…00` for every other kind.

Transaction hashes:

```
inbox entry k, forced or a void deposit: keccak256(abi.encodePacked("EG.in.v3", uint64 k))
inbox entry k, a credited deposit:       keccak256(abi.encodePacked("EG.dep.v3", uint64 k, address recipient, bytes32 salt))
user transaction:                        keccak256(abi.encodePacked("EG.utx.v3", keccak256(data), keccak256(signature)))
```

Every transition has a payout `(payTo, payAmount)`. It is `(to, amount)` for an EXIT that took effect, `(depositor, amount)` for a void DEPOSIT, and `(0x00…00, 0)` for everything else.

### Validity

A batch consumes `nIn = inboxEnd - inboxStart` inbox entries. They must be its first `nIn` transitions, in inbox order: transition `i < nIn` has the hash of entry `inboxStart + i` and that entry's effect. Every later transition is a user transaction, valid only if every rule for its kind holds against the state before it:

- **Every kind:** `nonce == from.nonce`, `from.nonce < 2^64 - 1`, `from` has a bound key, and the signature verifies under that key.
- **TRANSFER:** `from != to` and `to != 0`; `amount > 0` and `amount % 10^12 == 0`; `amount <= from.balance`; and `from` may spend `amount` (section 6).
- **EXIT:** `to != 0`; `amount >= minExit` and `amount % 10^12 == 0`; `ref == 0`; `amount <= from.balance`; and `from` may spend `amount`.
- **POLICY:** `to != from`, `amount % 10^12 == 0`, `ref == 0`.
- **FREEZE, UNFREEZE, CANCEL:** `to != from`, `amount == 0`, `ref == 0`, and after settling `to`'s policy, its guardian is `from`.
- **A credited DEPOSIT:** the opening matches the commitment and names a recipient other than 0.

A forced transaction carries the same rules, except the signature, which the contract already checked.

**Created leaves.** A transition creates at most one account leaf: a credited deposit's recipient, a transfer's recipient, the signer of a POLICY or a guardian action whose leaf was empty. The new leaf takes the transition's `blind`, which must not be 0. The transition records `blind`; when it creates no leaf, `blind` is 0.

A batch that contains an invalid transition, a wrong total or a wrong payout is fraudulent. The sequencer must leave invalid transactions out.

## 9. Batches

| Field | Meaning |
|---|---|
| `index` | Next batch number (equals the number of live batches) |
| `prevState` | The previous live batch's state, or `GENESIS` for the first |
| `accountsRoot`, `supply`, `exited` | The state after all transitions |
| `transitionsRoot` | Merkle root of the transition leaves (below) |
| `txCount` | Number of transitions, 1 to `maxTxsPerBatch` |
| `inboxStart`, `inboxEnd` | The inbox range consumed |
| `time` | The batch's clock, for policies |
| `dataHash` | `keccak256` of the sealed payload bytes passed in the same call |
| `plaintextHash` | `keccak256(abi.encodePacked("EG.plain.v3", bytes32 salt, plaintext))` |

The contract refuses a batch unless all of these hold:

1. The active sequencer's bond is at least `minBond()` (section 17), and the escape hatch is not open.
2. `index` is the number of live batches, `prevState` is the head state, and `1 <= txCount <= maxTxsPerBatch`.
3. `inboxStart` is the previous batch's `inboxEnd` (0 for the first), `inboxEnd` is at most the inbox length, and `inboxEnd - inboxStart <= txCount`.
4. `time` is at least the previous batch's `time` and at most `block.timestamp`.
5. `dataHash` matches the sealed payload.
6. **The books balance:** `supply + exited` equals the deposits consumed so far, which is the previous batch's `supply + exited` plus every DEPOSIT amount in `[inboxStart, inboxEnd)`. And `exited` is not less than the previous batch's.
7. **Nothing is left waiting:** if the inbox has an entry at `inboxEnd` that was queued at least `inclusionDelay` ago, the batch must hold inbox entries only, and be full (`inboxEnd - inboxStart == txCount == maxTxsPerBatch`).
8. The signature verifies over the batch text under the active sequencer's bound key.

The contract records the active sequencer as the batch's `signer`, and emits it with the batch. The active sequencer signs:

```
exitgov:batch:v3
rollup:<contract>
index:<n>
prev:<bytes32>
accounts:<bytes32>
supply:<wei>
exited:<wei>
transitions:<bytes32>
txs:<n>
inbox:<start>..<end>
time:<unix seconds>
data:<bytes32>
plain:<bytes32>
```

The batch's `postState` is `state(accountsRoot, supply, exited)`.

### Transition tree

```
transitionLeaf(i) = keccak256(abi.encodePacked("EG.tr.v3", uint32 i, bytes32 txHash, bytes32 preState, bytes32 postState,
                                               address payTo, uint256 payAmount, bytes32 blind))
```

Pad the leaves with `0x00…00` up to `2^d` entries, where `d = ceil(log2(txCount))` (`d = 0` when there is one transition). Each internal node is `keccak256(left || right)`. A proof is `d` siblings from the leaf level up, read with the index bits from least significant.

Transition 0 starts at `prevState`, each transition starts where the previous one ended, and the last ends at `postState`.

### Data

- **Plaintext.** `abi.encode(PlainTransition[])`, where `PlainTransition = (uint8 kind, address from, address to, uint256 amount, uint64 nonce, bytes32 ref, uint64 inboxIndex, bytes signature, bytes32 salt, bytes32 blind, bytes32 accountsRoot, uint256 supply, uint256 exited, address payTo, uint256 payAmount)`. The last five fields are the state after the transition and its payout, so every leaf can be rebuilt from the plaintext alone. For an inbox transition, `kind` is 1 or 4, `inboxIndex` names the entry, and the user fields are empty; for a credited DEPOSIT, `to` is the recipient and `salt` opens the commitment. For a user transaction, `inboxIndex` and `salt` are 0.
- **Sealed payload.** A QoreSeal envelope (ML-KEM-1024, `mlkem` mode) of `salt || plaintext`, to every operator and every reader, with purpose `exitgov-batch:<contract>:<index>`. It is passed as calldata to `submitBatch`. The contract stores only its hash.

## 10. Attestations and finality

An operator whose bond is at least `minBond()`, having opened a batch's sealed data and replayed it, finding every transition valid and the totals right, may sign:

```
exitgov:attest:v1
rollup:<contract>
signer:<address>
batch:<n>
state:<bytes32 postState>
data:<bytes32 dataHash>
```

`attest(b, signer, pubkey, signature)` accepts it only for the next batch in order (`b == attestedCount`, `b` live), only from a bonded operator, and only from a signer other than the batch's own. It sets `attestedCount = b + 1` and records the signer as the batch's voucher. Vouching is a stake: if the batch is proven wrong, before or after it is final, the voucher's bond is slashed with the signer's (section 11).

Batch `b` is final when:

1. `b` is live and no reveal is pending on `b` or any earlier batch; and
2. `block.timestamp >= submittedAt + challengePeriod` if `b < attestedCount`, or `block.timestamp >= submittedAt + slowPeriod` otherwise.

An attestation never skips the challenge window; it only keeps a batch from waiting the long one.

Batch `b` is **settled** when it is final and `b < attestedCount`. Only a settled batch pays out (section 13), only a settled batch can be the hatch state (section 15), and only a settled batch is convicted rather than dropped (section 11). A batch nobody vouched for is never settled, however old: the next batch may build on it, but it moves no money and can still be dropped.

## 11. Fraud proofs

Anyone may challenge a live batch. A failed challenge reverts. An upheld challenge against a batch that is **not settled**, not final or not vouched for:

- deletes the batch and every later batch, and lowers `attestedCount` to the batch's index if it was higher;
- slashes the whole bonds of the batch's signer and of its voucher, if it has one: half to the challenger, half to the reserve. Later batches it drops are not slashed, whoever signed or vouched for them;
- leaves the signer unable to submit until its bond is topped up. If the signer is the active sequencer, another operator may take over at once (section 17).

**The reserve** is QOR the contract holds outside the escrow, `reserve()`. It does not count towards the minimum bond, the budget or the deposit room, so a slash can neither lift the minimum bond nor widen what can leave. It pays for the repairs below.

A batch nobody vouched for paid nothing (section 13), so dropping it undoes nothing that left. That holds however old it is, so a lie that went final while every watcher was away is still only dropped.

An upheld challenge against a batch that **is settled** convicts it. The signer's and the voucher's bonds are slashed as above, so far as they are still held (section 17 says when a bond can leave), and the contract emits `BatchConvicted(index, challenger, reason, slashed)`. What else happens depends on what the batch lied about.

**A payout** (reason 9, from `challengeTransition`). Re-executing the transition found its state right and its payout wrong, and gives the payout the transition should have recorded. The contract:

1. marks the transition's payout as convicted, so its claim can never be made and the same transition cannot be convicted again (`AlreadyConvicted`). Each lying transition of a batch is convicted on its own;
2. voids the lie's claim, if one is queued: nothing more of it is paid, and whatever it had already paid moves from the reserve into the escrow, as far as the reserve goes;
3. queues the right payout, if it is more than zero, as an exit claim of the same batch, and emits `PayoutCorrected(claimId, batch, position)`;
4. freezes payouts for `freezeDuration`, as if a watcher had raised an alarm, so the watchers can look for more.

The batch stays: its state is honest, and the operators carry on from it. Its lie had a second operator's vouch, so it may have been paid, and the reserve, which by then holds half of both slashed bonds, pays the right payee again. A queued claim not yet paid costs the reserve nothing.

**Anything else.** Nobody honest knows the accounts behind the claimed state, so nobody can build on it. The contract closes the rollup at the last sound state:

1. it deletes the batch and every later batch, as a rejection would;
2. exit claims queued from those batches are voided when the queue reaches them, as far as they are unpaid (section 13);
3. the whole reserve moves into the escrow;
4. the escape hatch opens, with the state of the batch before it as the hatch state (section 15).

Payments in the dropped batches are undone: they were built on a state nobody could check, and each account leaves with its balance before them. An exit from them that was already paid stays paid, so its account could be paid twice; under section 13's rule each such exit needed a vouch from a second operator, and the reserve moved into the escrow covers it as far as it goes. A batch's state is convicted at most once.

**After the hatch opens.** The hatch state is a settled batch, and so is every batch under it, so a state lie in any of them is still convicted the same way. The hatch moves back to the batch before the lie, and every hatch exit taken from a later state is voided with the other claims from the dropped batches (section 15). This answers two operators who lie together, then convict a later decoy of their own to close the rollup at their lie.

| Function | Proves |
|---|---|
| `challengeTransition` | The challenger opens transition `i` against `transitionsRoot`, opens its pre- and post-state digests into their roots and totals, and supplies the transaction and the account proofs, each with its balance, nonce, blind and policy. The contract re-executes it at the batch's `time`. For an inbox transition, the contract supplies the inbox entry itself. The batch is fraudulent if the transaction breaks a rule in section 8, or if the computed accounts root, totals or payout differ from the claimed ones. If the challenger's own openings, proofs or public key do not check out, the call reverts. An inactive precompile also reverts the call; it never counts as fraud |
| `challengeLink` | One of: transition 0 does not start at `prevState`; the last transition does not end at `postState`; transition `i` does not start where `i - 1` ended; or a leaf inside `txCount` is empty |
| `challengeData` | The revealed plaintext (with its salt) hashes to `plaintextHash` but does not rebuild `transitionsRoot` and `txCount` |
| `rejectUnrevealed` | A reveal was demanded and its deadline passed without one |

The challenger supplies two account proofs: the first against the pre-state's accounts root, the second against the root after the first account's update. For a transfer, they are `from` then `to`; for a guardian action, the guarded account then the guardian; otherwise there is one, the signer's or the deposit recipient's. In that order, a transition can create only its last-updated leaf, so no proof ever depends on a new leaf's blind. A deposit's transition hash says which way it went: a credited deposit's hash names the recipient and salt the sequencer used, so the challenger supplies them as they are, and a credit whose opening does not match the commitment is an invalid transaction. Without that, a sequencer could credit itself a deposit whose opening nobody knows, and nobody could prove otherwise.

| Code | Reason |
|---|---|
| 1 | INVALID_TX |
| 2 | WRONG_POST_STATE: the accounts root or a total |
| 3 | BAD_START |
| 4 | BAD_END |
| 5 | BROKEN_CHAIN |
| 6 | EMPTY_LEAF |
| 7 | DATA_MISMATCH |
| 8 | UNREVEALED |
| 9 | WRONG_PAYOUT |

## 12. Data availability

Watchers and readers decrypt each sealed payload. If a watcher cannot decrypt it, or the plaintext does not match the batch, it raises an alarm with reason `DATA_UNAVAILABLE`. That always freezes payouts (section 16).

A reader that cannot decrypt it signs a demand instead, which does not freeze payouts:

```
exitgov:demand:v1
rollup:<contract>
reader:<address>
batch:<n>
data:<bytes32 dataHash>
```

`demandReveal(b, reader, pubkey, signature)`, which anyone may relay, accepts it from a named reader for a live batch.

If the batch is not final, nobody has attested it, and no reveal is pending on it, the alarm or the demand starts a reveal obligation: the sequencer must call `revealPlaintext(b, salt, plaintext)` within `revealWindow`. The batch and every later one cannot finalize until it does. If the deadline passes, anyone can call `rejectUnrevealed(b)`, and the services do. So a sequencer that seals a batch to the operators but leaves a reader out is caught: the reader demands the data, and the batch is revealed or rejected.

An attested batch cannot be forced open. If the sequencer and an attester collude against an honest watcher, the honest watcher can no longer force a reveal and prove fraud. It can still freeze payouts, and lifting the freeze needs every watcher, so the collusion ends in a frozen bridge, not a drained one.

A reveal makes that batch public.

## 13. Payouts

1. A transition with a payout: an EXIT, a FORCED exit that took effect, or a void DEPOSIT. Its transition leaf records the payout.
2. Once the batch is settled, final **and vouched for by a bonded operator** (`b < attestedCount`), anyone calls `claimPayout(b, opening)`, where the opening is the transition leaf's fields and its proof against `transitionsRoot`. The contract queues `payAmount` to `payTo`, once per transition. The claim shows the batch, the position, the destination and the amount. It does not show which account paid. The rule holds after the hatch opens too, when every batch left standing is settled.
3. Anyone calls `processQueue(maxSteps)`. While payouts are not frozen, it pays queued claims in order from the budget, partially if needed. A claim keeps its place until it is fully paid. If a payment fails, the amount is credited to `owed[to]` for `withdrawOwed()`, so one recipient cannot block the queue. A claim the watchers vetoed (section 16), or a conviction voided (section 11), is skipped; its unpaid part stays in the escrow, and the contract emits `ClaimVoided(claimId, dropped)` for a voided one.

**Why a vouch.** A batch nobody vouched for still becomes final after `slowPeriod`, and the next batch builds on it, but it moves no money until an operator other than its signer stakes its bond on it. So every QOR that leaves through `claimPayout` has two bonds behind it, each at least `bondBps` of the escrow. A lie that went final while every watcher was away cannot be paid, through a claim or through the hatch (section 15), and is dropped whenever it is proven. The cost: while no bonded watcher is online, exits wait for one, instead of leaving unwatched at the budget's pace; and if the operators all stop, transfers nobody vouched for are undone.

The budget is a token bucket over the escrow:

```
base     = max(escrow, budgetFloor)
capacity = base * burstBps / 10000
refill   = base * refillBpsPerHour / 10000 per hour, accrued per second
tokens   = min(capacity, tokens + refill * elapsed)
```

A payment never exceeds the escrow. Above the floor, the floor changes nothing. The bucket starts empty. Places in the queue go by arrival, never by fee.

## 14. Promises

When the active sequencer accepts a transfer, it may return a promise:

```
exitgov:promise:v2
rollup:<contract>
sequencer:<address of the signing operator>
tx:<bytes32 transaction hash>
to:<address>
amount:<wei>
batch:<n>
by:<unix seconds>
```

It promises that the transaction will be a transition of a live batch with index at most `batch`, submitted no later than `by`, whoever signs that batch. If not, the bond of the operator named in `sequencer` pays `amount` to `to`. The payee can check the promise in a browser within a second of paying: the signature, the operator's bound key, that it is the active sequencer, and the bond behind it.

- `claimPromise(promise, signature)`: anyone, once `block.timestamp > by`. The contract checks that `sequencer` is an operator and the signature verifies under its bound key, and opens a claim that may be answered until `block.timestamp + answerWindow`. One claim per promise.
- `answerPromise(promiseId, b, opening)`: anyone, while the claim is open. It closes the claim as kept if batch `b` is live, `b <= batch`, its `submittedAt <= by`, and the opening is a transition of `b` whose `txHash` is the promised one.
- `settlePromise(promiseId)`: anyone, once the answer window has passed with no answer. It moves `min(amount, bond)` from the named operator's bond into the escrow and queues it as a payout to `to`. A promise is paid at most once.

The court counts each operator's open claims; an operator cannot withdraw its bond while one is open (section 17). The services answer every claim on a kept promise, so a claim on a kept promise costs its claimant gas and nothing more. A promise is only as good as the bond behind it: the sequencer stops promising when the amounts outstanding reach its bond, and a payee should claim a broken promise within `slowPeriod` of its signer being replaced, after which the bond may be withdrawn.

## 15. The escape hatch

The hatch lives in a `Hatch` contract deployed just before the governor, naming the address the governor will have; the governor's constructor checks that it does. Only the hatch may tell the governor to close or queue a hatch payout, and only the governor may record the hatch state; each boundary has its own tests. The governor keeps `hatchOpen()` and `hatchOpenedAt()`; the hatch keeps the rest, and its own events.

**The hatch state is always settled.** Whichever way the hatch opens, it opens at a batch that is final and that a second bonded operator vouched for, or at `GENESIS` if there is none. A sequencer alone cannot make a state the hatch state.

The hatch opens in one of two ways.

**Every operator stopped.** `Hatch.open()` may be called by anyone once both hold:

- the oldest inbox entry no batch has consumed was queued at least `hatchDelay` ago;
- the newest vouched batch, `attestedCount - 1`, is final.

`hatchDelay` is longer than `takeoverDelay`, so while any operator is online and bonded, a takeover comes first and this never happens. The governor first drops every batch nobody vouched for, without slashing anyone: they may be honest, and nothing was paid from them. The newest vouched batch's state is the hatch state, and the deposits the dropped batches took are refunded. The active sequencer's bond is forfeited to a hatch pool: it let the rollup stop.

**A state lie was convicted** (section 11). The convicted batch and every later one are gone, so the state of the batch before it is the hatch state, and every deposit those batches took is refunded. Nobody's bond goes to the pool: the active sequencer may be honest, and the slashed bonds are already in the escrow.

**A state lie was convicted after the hatch opened** (section 11). The hatch moves back to the batch before it the same way. Each hatch exit is recorded with the hatch state it was taken from, and those taken from a later state are voided when the queue reaches them, as far as they are unpaid. Accounts exit again from the earlier state. A refund stays good, since an earlier hatch state consumed fewer deposits.

Each time, the hatch emits `HatchOpened(batches, inboxEnd, accountsRoot)`. From the first, `submitBatch`, `deposit`, `forceTx`, `attest` and takeovers revert.

- `hatchExit(proof)` queues the account's whole balance in the hatch state, paid to the account itself, once per account and hatch state (`exitedAt(account)` names the state by its batch count). Anyone may call it. The account's policy does not apply: the money goes only to the account's own address. The proof is an account proof against the hatch state, which takes the whole state to build: it comes from an operator or a reader, or from an account receipt the account saved for the hatch state's batch (section 18).
- `refundDeposit(k)` queues the amount of DEPOSIT entry `k` to its depositor, if no batch left standing consumed it. Anyone may call it.
- **The hatch pays its way.** Each `hatchExit` and `refundDeposit` pays its caller `hatchReward` from the pool while it lasts, so whoever carries the accounts out, ours or anyone's, is paid for the gas.
- Payouts from settled batches stay claimable (section 13).

Everything still leaves through the budget, the queue and the freeze.

## 16. Watchers

| Message | Signed data | Effect |
|---|---|---|
| Alarm | `exitgov:alarm:v1\nrollup:<contract>\nwatcher:<address>\nbatch:<n>\nreason:<n>\nseq:<n>` | Freezes payouts until `now + freezeDuration` and increments `freezeCount`. `seq` must equal the watcher's next alarm sequence. Reason 1 = INVARIANT, 2 = DATA_UNAVAILABLE (section 12), 3 = MANUAL |
| Resume | `exitgov:resume:v1\nrollup:<contract>\nwatcher:<address>\nfreeze:<freezeCount>` | `resumeQuorum` different watchers end the freeze at once |
| Veto | `exitgov:veto:v1\nrollup:<contract>\nwatcher:<address>\nclaim:<id>` | Only while frozen. `resumeQuorum` different watchers drop one queued claim |

One watcher can stop payouts but cannot restart them or remove a claim alone. A compromised watcher can stall exits but cannot take funds.

## 17. Operators, bonds and takeover

The operators are the first sequencer and every watcher, fixed at deployment. Exactly one is the active sequencer, `sequencer()`; at deployment it is the first sequencer. Every operator follows the rollup: batches and deposit openings are sealed to all of them (sections 7 and 9), and each replays every batch, so any of them holds the state needed to carry on.

**The `Operators` contract.** `ExitGovernor` creates it at deployment, with the operators and the bond parameters. It holds every operator's bond and decides takeovers and withdrawals. Only the governor may ask it to check a batch's signer or voucher, slash, or close out at the hatch; only the promise court may have it pay a promise; and the governor accepts QOR only from it. Each of these boundaries has its own tests.

**Bonds.** Each operator has its own bond, `bondOf(operator)`. `postBond(operator)` adds to it; anyone may pay. A bond answers for the batches its operator signed or vouched for (sections 10 and 11) and pays that operator's broken promises (section 14).

**The minimum bond keeps up with the escrow.** `minBond() = max(bondFloor, escrow * bondBps / 10000)`. The active sequencer needs `bondOf(sequencer) >= minBond()` to submit, and an operator needs it to vouch or take over.

**Deposits stop where the bonds stop.** A deposit that lifted the minimum past the operators' bonds would stop the sequencer, and anyone could do it on purpose. So `deposit` takes at most `depositRoom()`: how far the escrow can grow before the minimum bond passes the **second-largest** operator bond.

```
cover       = the second-largest bondOf among the operators
depositRoom = 0                                          if cover < bondFloor
            = cover * 10000 / bondBps - escrow           otherwise, or 0 if that is negative
```

So at least two operators can always act: one to sequence, and one to vouch or take over. Operators widen the room by bonding more. A slash, a withdrawal or a promise paid can still leave the escrow above what the bonds cover; that only narrows the room to zero until someone bonds.

**Takeover.** An operator that is not active may sign:

```
exitgov:takeover:v1
rollup:<contract>
operator:<address>
era:<n>
```

`era` is the number of takeovers so far (0 at deployment). `takeOver(operator, pubkey, signature)`, which anyone may relay, makes the operator the active sequencer if all of these hold:

1. The escape hatch is not open, and the operator is an operator other than the active one.
2. The operator's bond is at least `minBond()`.
3. The active sequencer is **silent** or **unbonded**:
   - silent: the oldest inbox entry no batch has consumed was queued at least `takeoverDelay` before now, counting from the last takeover if that was later. A batch had to take that entry within `inclusionDelay` (section 9), so a silent sequencer is at least `takeoverDelay - inclusionDelay` late. The contract requires `inclusionDelay < takeoverDelay < hatchDelay`;
   - unbonded: `bondOf(sequencer) < minBond()`, as after a fraud proof. It could not submit anyway.
4. The signature verifies under the operator's bound key, for the current era.

The contract then records when the previous sequencer was replaced, makes the operator active, increments `era`, restarts the silence clock, and emits `SequencerReplaced(era, previous, operator, reason)`, with reason 1 for silent and 2 for unbonded. **Silence costs:** if the reason is silence, `silenceFine` (or what is left of the bond) moves from the previous sequencer's bond to the new one's.

The new sequencer continues from the head state. It must take the waiting inbox entries first, under the usual rule. Transactions the old sequencer accepted but never batched are lost; their signers send them again. A promise the old sequencer signed is kept if any batch includes its transaction in time, and otherwise paid from the old sequencer's bond.

**Silence needs an inbox entry.** A sequencer that stops while nobody uses the rollup leaves no trace on chain. Users who are ignored force their transactions (section 7), which starts the clock. An operator that finds the active sequencer unreachable may start it too, with a probe: a forced EXIT of 0 QOR from its own account. The probe is an invalid transaction, so applying it changes nothing, but a batch must still take it.

**Withdrawal.** `withdrawBond(operator)`, which anyone may call, pays the operator's whole bond to the operator if:

1. the operator is not the active sequencer, or the escape hatch is open;
2. at least `slowPeriod` has passed since it was last replaced, or since the hatch opened;
3. at least `slowPeriod` has passed since it last signed or vouched for a batch (`lastBackedAt(operator)`);
4. every batch it signed or vouched for is final or gone;
5. no claim on its promises is open in the promise court.

An operator that was never active may withdraw `slowPeriod` after its last vouch. A vouched batch is final after `challengePeriod`, but it can be convicted at any time after that, and only the bonds still held answer for it. Rule 3 keeps the voucher's bond for the same window that a batch nobody vouched for waits to be final.

## 18. Receipts, requests and proofs of payment

Three kinds of receipt, each a JSON file the verifier checks against the chain:

- **Account receipt.** A batch header, the sequencer's public key and signature, and an account proof: balance, nonce, blind, policy and 160 siblings. It shows the account's balance and rules in that batch.
- **Payout receipt.** A batch header, the sequencer's public key and signature, and a transition opening with its proof. It shows a payout of an amount to an address.
- **Proof of payment.** A payout receipt's header, signature and opening, plus the transfer's fields, its reference text, the payer's signature and public key. It shows that the payer signed "pay this amount to this payee for this reference", and that the transfer is in a settled batch.

The verifier rebuilds the batch text and checks the signature offline; checks that the key is the bound key of the batch's recorded signer; checks that the batch is live, unchanged and settled, final and vouched for; and checks the proof against the header. For a proof of payment it also rebuilds the transfer's text, checks the payer's signature offline and the payer's key against the contract's binding, checks that `ref` is `keccak256` of the reference text, and that the opening's `txHash` is the transfer's hash.

**A payment request** is a link with the payee, the amount and the reference text. The payer's page shows the transfer text, with `ref = keccak256(UTF-8(reference))`, for the payer to sign.

## 19. Account data from the services

The sequencer and the watchtowers hold every account's balance, policy and proofs. They answer for an account only after it signs in:

```
exitgov:signin:v1
rollup:<contract>
account:<address>
expires:<unix seconds>
```

The signature must verify under the account's registered ML-DSA-87 key, and `expires` must be in the future and at most 24 hours ahead. A service that accepts it returns a session token that is valid until `expires`. Whatever needs no sign-in is public: watchtower status, the board, relaying signed messages, payout openings, and promise answers.

## 20. Parameters

| Parameter | Main deployment | Drill deployment |
|---|---|---|
| `chainIdString` | `qorechain-diana` | `qorechain-diana` |
| `challengePeriod` | 3,600 s | 300 s |
| `slowPeriod` | 86,400 s | 900 s |
| `revealWindow` | 1,800 s | 300 s |
| `freezeDuration` | 21,600 s | 600 s |
| `inclusionDelay` | 600 s | 120 s |
| `takeoverDelay` | 1,800 s | 240 s |
| `hatchDelay` | 7,200 s | 600 s |
| `policyDelay` | 86,400 s | 300 s |
| `answerWindow` | 3,600 s | 180 s |
| `burstBps` | 200 (2% of escrow) | 200 |
| `refillBpsPerHour` | 2,000 (20% of escrow per hour) | 2,000 |
| `budgetFloor` | 10 QOR | 5 QOR |
| `bondFloor` | 5 QOR | 1 QOR |
| `bondBps` | 2,000 (20% of the escrow) | 2,000 |
| `silenceFine` | `bondFloor / 10` | `bondFloor / 10` |
| `hatchReward` | `bondFloor / 20` per exit or refund | `bondFloor / 20` |
| `minDeposit` | 1 QOR | 0.1 QOR |
| `minExit` | 0.1 QOR | 0.01 QOR |
| `maxTxsPerBatch` | 32 | 32 |
| `resumeQuorum` | the number of watchers | the number of watchers |

`maxTxsPerBatch` is 32 because the public RPC caps `eth_call` and `eth_estimateGas` at 5,000,000 gas (`evidence/2026-11-20-rpc-gas-cap.txt`), a batch must be simulated before it is sent, and a full batch of 32 and its data challenge each stay under 4,000,000 (`contracts/test/Gas.t.sol`).

Size limits a batch before gas does. The public RPC refuses any request over 128 KiB, about 65,400 bytes of calldata (EVIDENCE row 92), and each user transaction carries its 4,627-byte ML-DSA-87 signature in the sealed data: with five recipients, a batch holds nine signed transfers in 62,788 bytes. The reference sequencer drafts every batch under 64,000 bytes of calldata. Inbox steps carry no signature, since the contract supplies the entry itself, so a full batch of 32 inbox entries, which rule 7 of section 9 can require, comes to about 33,500 bytes: 544 bytes of plaintext a step on the same base.

## 21. Not covered in version 7

- Hiding payments from the operators and the readers. That needs zero-knowledge proofs, and the practical one on this chain, Groth16, is not post-quantum.
- Replacing an account's key, and delegate keys with their own caps.
- Adding or removing operators. The set is fixed at deployment.
- Exits when every reader of the sealed state is gone, for an account that kept no receipt for the hatch state's batch. A hatch exit needs a proof that takes the whole state to build.
- Two operators lying together. A batch one signs and the other vouches for can be claimed once final, and paid at the budget's pace until someone convicts it. The repair is paid from the reserve, which holds half of both their bonds; past that, the escrow is short. A conviction after their bonds are gone, such as a second one of theirs, pays the challenger nothing.
- A lie convicted more than `slowPeriod` after its last signature or vouch. Its operators may have taken their bonds out by then, and only what is still held answers for it.
- Transfers nobody vouched for when every operator stops. The hatch drops them, so they are undone, though nothing is lost: each account leaves with its balance before them.
- QOR the dropped batches paid before a conviction. A hatch exit paid from a lying state before the hatch moves back stays paid, and the reserve covers it as far as it goes.
- QOR that belongs to nobody: what is left of the reserve, and of the escrow once every claim is paid, stays in the contract.
- Detecting a stopped sequencer without an inbox entry. Operators probe it off chain, and a probe costs a transaction.
- Mainnet. The precompiles are inactive there.
