# Exit Governor: protocol specification, version 2

Status: draft, 20 Nov 2026. The contracts (`contracts/src`) and the TypeScript library (`packages/core`) both implement this file. Shared test vectors in `vectors/` keep them from drifting. Version 1, which is still deployed, is specified in [SPEC-v1.md](SPEC-v1.md).

## 1. What it is

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react, and whose ledger the public cannot read. Execution happens off chain. An EVM contract on QoreChain, `ExitGovernor`, holds the escrow and settles batches. It hands fraud checks to a stateless `Adjudicator` contract.

- It accepts a batch only with a valid ML-DSA-87 signature from the sequencer, and only if the batch's totals balance against the deposits the contract counted itself.
- It lets anyone prove a wrong batch while the batch is not final. A batch that a watcher or the auditor has vouched for becomes final after an hour; one that nobody has vouched for waits a day.
- It pays exits to any address, first come, first served, through a budget sized to the escrow. A claim shows the destination and the amount, never the account that paid.
- It lets watchers freeze payouts with ML-DSA-87-signed alarms.
- It lets users force their exits past a sequencer that ignores them, and lets everyone leave through an escape hatch if the sequencer stops.

There is no admin key. Every parameter is fixed at deployment.

### Changes from version 1

| Area | Version 1 | Version 2 |
|---|---|---|
| Account leaf | Balance, nonce and a lifetime exit total | Balance and nonce |
| State | The account tree's root | A digest of the account tree's root and two totals: `supply` and `exited` |
| Exits | Paid to the exiting account, claimed with the account's balance proof | Paid to an address named in the signed exit, claimed with the transition alone |
| Deposits | A deposit queue | An inbox of deposits and forced exits, which batches must not leave waiting |
| Finality | One hour | One hour after a signed attestation, otherwise one day |
| Reveals | Any watcher can force one | Only for a batch nobody has attested |
| Sequencer stops | Balances are stuck | Anyone opens the escape hatch, and every balance leaves through the budget |

## 2. Actors

| Actor | Identity | Can do |
|---|---|---|
| User | A QoreChain account (20-byte address) with an ML-DSA-87 key registered on chain with proof of possession | Deposit, sign transfers and exits, force an exit |
| Sequencer | One account, fixed at deployment, with a registered key and a bond in the contract | Sign batches. Anyone may relay its signed batch |
| Watcher | A fixed set of accounts with registered keys | Sign attestations, alarms (freeze), resumes and vetoes. Anyone may relay them |
| Auditor | One account with a registered ML-DSA-87 key and a published ML-KEM-1024 key | Reads the sealed batch data and signs attestations. No other power |
| Challenger | Anyone | Send a fraud proof. Gets half of the slashed bond |
| Relayer | Anyone | Relay any signed message, claim any final payout, pay the queue |

## 3. Units and text formats

- Amounts are in wei of native QOR (18 decimals on the EVM lane). Every rollup amount must be a whole multiple of 10^12 wei (1 uqor).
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

The contract keeps `keyHash[account] = keccak256(pubkey)`. It snapshots the key the first time it sees the account, from the `pqcKeyStatus` precompile (`0x…0a02`). Binding requires `registered == true`, `algorithmId == 1` (ML-DSA-87), `possessionProven == true` and a 2,592-byte key. A binding never changes. Whoever needs a signature checked passes the public key in calldata, and the contract checks it against the bound hash.

Binding happens in the constructor (the sequencer, every watcher and the auditor), in `deposit()` (the depositor), in `forceExit` (the exiting account), and in `bindKey(account)`, which anyone may call for any account.

## 5. Rollup state

Accounts live in a sparse Merkle tree of depth 160, keyed by the account address.

```
accountLeaf(account) = 0x00…00                     if balance == 0 and nonce == 0
                     = keccak256(abi.encodePacked("EG.acct.v2", address account, uint256 balance, uint64 nonce))
H(a, b)              = 0x00…00 if a == 0 and b == 0, else keccak256(a || b)
```

To compute the accounts root from a leaf and 160 siblings (`siblings[0]` is next to the leaf), start with `node = leaf`. For each level `l` from 0 to 159, let `bit = (uint160(account) >> l) & 1`. If `bit == 0`, set `node = H(node, siblings[l])`; otherwise `node = H(siblings[l], node)`. The empty tree has root `0x00…00`.

The rollup state is the accounts root together with two totals:

- `supply`: the sum of all balances;
- `exited`: the total ever moved out of balances by exits.

```
state(accountsRoot, supply, exited) = keccak256(abi.encodePacked("EG.state.v2", bytes32 accountsRoot, uint256 supply, uint256 exited))
GENESIS = state(0x00…00, 0, 0)
```

Every valid transition keeps `supply + exited` equal to the total deposited so far. Section 8 shows how the contract checks that.

## 6. The inbox

The contract appends two kinds of entry to one inbox. Each records the time it was queued.

| Kind | Code | Queued by | Fields |
|---|---|---|---|
| DEPOSIT | 1 | `deposit()`, payable, from the account itself. `msg.value >= minDeposit` and a multiple of 10^12 | `account`, `amount` |
| FORCED_EXIT | 4 | `forceExit(account, to, amount, nonce, pubkey, signature)`, by anyone. The signature is the account's ML-DSA-87 signature over the EXIT text of section 7, checked on chain. `amount >= minExit`, a multiple of 10^12, and `to != 0` | `account`, `to`, `amount`, `nonce` |

A forced exit is the same signed exit a user sends to the sequencer. If the sequencer ignores it, the user, a watchtower or anyone else holding it can queue it on chain. The nonce stops it from running twice.

Batches consume the inbox in order (section 8).

## 7. Transactions

| Kind | Code | Signed by | Effect |
|---|---|---|---|
| DEPOSIT | 1 | nobody (an inbox entry) | `account.balance += amount`, `supply += amount` |
| TRANSFER | 2 | `from` | `from.balance -= amount`, `from.nonce += 1`, `to.balance += amount` |
| EXIT | 3 | `from` | `from.balance -= amount`, `from.nonce += 1`, `supply -= amount`, `exited += amount`, payout of `amount` to `to` |
| FORCED_EXIT | 4 | `account`, when queued | If `nonce == account.nonce` and `amount <= account.balance`: the same effect as EXIT. Otherwise nothing changes and there is no payout |

Signed data:

```
exitgov:tx:v2
rollup:<contract>
kind:transfer
from:<address>
to:<address>
amount:<wei>
nonce:<n>
```

```
exitgov:tx:v2
rollup:<contract>
kind:exit
from:<address>
to:<address>
amount:<wei>
nonce:<n>
```

Transaction hashes:

```
inbox entry k:    keccak256(abi.encodePacked("EG.in.v2", uint64 k))
TRANSFER or EXIT: keccak256(abi.encodePacked("EG.utx.v2", keccak256(data), keccak256(signature)))
```

Every transition has a payout `(payTo, payAmount)`. It is `(to, amount)` for an EXIT and for a FORCED_EXIT that took effect, and `(0x00…00, 0)` for everything else.

### Validity

A batch consumes `nIn = inboxEnd - inboxStart` inbox entries. They must be its first `nIn` transitions, in inbox order: transition `i < nIn` has the hash of entry `inboxStart + i` and that entry's effect. Every later transition is a TRANSFER or an EXIT, and is valid only if every rule holds:

- **TRANSFER:** `from != to` and `to != 0`; `amount > 0` and `amount % 10^12 == 0`; `nonce == from.nonce`; `amount <= from.balance`; `from` has a bound key; the signature verifies under that key.
- **EXIT:** `to != 0`; `amount >= minExit` and `amount % 10^12 == 0`; and the same nonce, balance, key and signature rules.

A batch that contains an invalid transition, a wrong total or a wrong payout is fraudulent. The sequencer must leave invalid transactions out.

## 8. Batches

| Field | Meaning |
|---|---|
| `index` | Next batch number (equals the number of live batches) |
| `prevState` | The previous live batch's state, or `GENESIS` for the first |
| `accountsRoot`, `supply`, `exited` | The state after all transitions |
| `transitionsRoot` | Merkle root of the transition leaves (below) |
| `txCount` | Number of transitions, 1 to `maxTxsPerBatch` |
| `inboxStart`, `inboxEnd` | The inbox range consumed |
| `dataHash` | `keccak256` of the sealed payload bytes passed in the same call |
| `plaintextHash` | `keccak256(abi.encodePacked("EG.plain.v2", bytes32 salt, plaintext))` |

The contract refuses a batch unless all of these hold:

1. The bond is at least `minBond`, and the escape hatch is not open.
2. `index` is the number of live batches, `prevState` is the head state, and `1 <= txCount <= maxTxsPerBatch`.
3. `inboxStart` is the previous batch's `inboxEnd` (0 for the first), `inboxEnd` is at most the inbox length, and `inboxEnd - inboxStart <= txCount`.
4. `dataHash` matches the sealed payload.
5. **The books balance:** `supply + exited` equals the deposits consumed so far, which is the previous batch's `supply + exited` plus every DEPOSIT amount in `[inboxStart, inboxEnd)`. And `exited` is not less than the previous batch's.
6. **Nothing is left waiting:** if the inbox has an entry at `inboxEnd` that was queued at least `inclusionDelay` ago, the batch must hold inbox entries only, and be full (`inboxEnd - inboxStart == txCount == maxTxsPerBatch`).
7. The sequencer's signature verifies over the batch text.

The sequencer signs:

```
exitgov:batch:v2
rollup:<contract>
index:<n>
prev:<bytes32>
accounts:<bytes32>
supply:<wei>
exited:<wei>
transitions:<bytes32>
txs:<n>
inbox:<start>..<end>
data:<bytes32>
plain:<bytes32>
```

The batch's `postState` is `state(accountsRoot, supply, exited)`.

### Transition tree

```
transitionLeaf(i) = keccak256(abi.encodePacked("EG.tr.v2", uint32 i, bytes32 txHash, bytes32 preState, bytes32 postState, address payTo, uint256 payAmount))
```

Pad the leaves with `0x00…00` up to `2^d` entries, where `d = ceil(log2(txCount))` (`d = 0` when there is one transition). Each internal node is `keccak256(left || right)`. A proof is `d` siblings from the leaf level up, read with the index bits from least significant.

Transition 0 starts at `prevState`, each transition starts where the previous one ended, and the last ends at `postState`.

### Data

- **Plaintext.** `abi.encode(PlainTransition[])`, where `PlainTransition = (uint8 kind, address from, address to, uint256 amount, uint64 nonce, uint64 inboxIndex, bytes signature, bytes32 accountsRoot, uint256 supply, uint256 exited, address payTo, uint256 payAmount)`. The last five fields are the state after the transition and its payout, so the transition's `postState` and every leaf can be rebuilt from the plaintext alone. For a DEPOSIT, `to` is the account and `from`, `nonce` and `signature` are empty. For a FORCED_EXIT, `from` is the account and `signature` is empty. For a TRANSFER or EXIT, `inboxIndex` is 0.
- **Sealed payload.** A QoreSeal envelope (ML-KEM-1024, QoreSeal's `mlkem` mode) of `salt || plaintext`, to every watcher and the auditor, with purpose `exitgov-batch:<contract>:<index>`. It is passed as calldata to `submitBatch`. The contract stores only its hash.

## 9. Attestations and finality

A watcher or the auditor that has opened a batch's sealed data and replayed it, finding every transition valid and the totals right, may sign:

```
exitgov:attest:v1
rollup:<contract>
signer:<address>
batch:<n>
state:<bytes32 postState>
data:<bytes32 dataHash>
```

`attest(b, signer, pubkey, signature)` accepts it only for the next batch in order (`b == attestedCount`, `b` live). It sets `attestedCount = b + 1` and records the signer.

Batch `b` is final when:

1. `b` is live and no reveal is pending on `b` or any earlier batch; and
2. `block.timestamp >= submittedAt + challengePeriod` if `b < attestedCount`, or `block.timestamp >= submittedAt + slowPeriod` otherwise.

Attestations are in order and submission times only grow, so a final batch's predecessors are final too. An attestation never skips the challenge window; it only keeps a batch from waiting the long one. A batch nobody vouched for, perhaps because every watcher was offline, stays open to fraud proofs for `slowPeriod`.

## 10. Fraud proofs

Anyone may challenge a live batch that is not final yet. A failed challenge reverts. An upheld challenge:

- deletes the batch and every later batch, and lowers `attestedCount` to the batch's index if it was higher;
- slashes the sequencer's whole bond: half to the challenger, half added to the escrow;
- leaves the sequencer unable to submit until its bond is topped up.

| Function | Proves |
|---|---|
| `challengeTransition` | The challenger opens transition `i` against `transitionsRoot`, opens its pre- and post-state digests into their roots and totals, and supplies the transaction and the account proofs. The contract re-executes it. For an inbox transition, the contract supplies the inbox entry itself. The batch is fraudulent if the transaction breaks a rule in section 7, or if the computed accounts root, totals or payout differ from the claimed ones. If the challenger's own openings, proofs or public key do not check out, the call reverts. An inactive precompile also reverts the call; it never counts as fraud |
| `challengeLink` | One of: transition 0 does not start at `prevState`; the last transition does not end at `postState`; transition `i` does not start where `i - 1` ended; or a leaf inside `txCount` is empty |
| `challengeData` | The revealed plaintext (with its salt) hashes to `plaintextHash` but does not rebuild `transitionsRoot` and `txCount` |
| `rejectUnrevealed` | A reveal was demanded and its deadline passed without one |

For a transfer, the challenger supplies the `from` proof against the pre-state's accounts root, and the `to` proof against the root after the `from` update.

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

## 11. Data availability

Watchers decrypt each sealed payload. If a watcher cannot decrypt it, or the plaintext does not match the batch, it raises an alarm with reason `DATA_UNAVAILABLE`. That always freezes payouts (section 14).

If the batch is not final, nobody has attested it, and no reveal is pending on it, the alarm also starts a reveal obligation: the sequencer must call `revealPlaintext(b, salt, plaintext)` within `revealWindow`. The batch and every later one cannot finalize until it does. If the deadline passes, anyone can call `rejectUnrevealed(b)`.

An attested batch cannot be forced open. Its attestation shows that at least one recipient could read it, so one watcher alone can no longer make the batch public. This trades some safety for confidentiality, and the threat model says so. If the sequencer and an attester collude against an honest watcher, the honest watcher can no longer force a reveal and prove fraud. It can still freeze payouts, and lifting the freeze needs every watcher, so the collusion ends in a frozen bridge, not a drained one.

A reveal makes that batch public.

## 12. Payouts

1. A batch includes an EXIT, or a FORCED_EXIT that takes effect. Its transition leaf records the payout.
2. Once the batch is final, anyone calls `claimPayout(b, opening)`, where the opening is the transition leaf's fields and its proof against `transitionsRoot`. The contract queues `payAmount` to `payTo`, once per transition. The claim shows the batch, the position, the destination and the amount. It does not show which account paid.
3. Anyone calls `processQueue(maxSteps)`. While payouts are not frozen, it pays queued claims in order from the budget, partially if needed. A claim keeps its place until it is fully paid. If a payment fails, the amount is credited to `owed[to]` for `withdrawOwed()`, so one recipient cannot block the queue.

The budget is a token bucket over the escrow:

```
base     = max(escrow, budgetFloor)
capacity = base * burstBps / 10000
refill   = base * refillBpsPerHour / 10000 per hour, accrued per second
tokens   = min(capacity, tokens + refill * elapsed)
```

A payment never exceeds the escrow. The floor matters when the queue holds the whole escrow, as it does when the escape hatch empties the rollup: a budget proportional to a shrinking escrow would pay each step a fixed fraction of what is left, and the last claims would never finish. Above the floor, the floor changes nothing.

The bucket starts empty. Places in the queue go by arrival, never by fee.

## 13. The escape hatch

`openHatch()` may be called by anyone once both hold:

- the oldest inbox entry no batch has consumed was queued at least `hatchDelay` ago;
- every live batch is final.

From then on, `submitBatch`, `deposit`, `forceExit` and `attest` revert. The state of the newest live batch is the hatch state (`GENESIS` if there is none).

- `hatchExit(account, balance, nonce, siblings)` queues the account's whole balance in the hatch state, paid to the account itself, once per account. Anyone may call it.
- `refundDeposit(k)` queues the amount of DEPOSIT entry `k` to its depositor, if no batch consumed it. Anyone may call it.
- Payouts from final batches stay claimable.

Everything still leaves through the budget, the queue and the freeze. Unconsumed forced exits need nothing: their balances are in the hatch state.

## 14. Watchers

| Message | Signed data | Effect |
|---|---|---|
| Alarm | `exitgov:alarm:v1\nrollup:<contract>\nwatcher:<address>\nbatch:<n>\nreason:<n>\nseq:<n>` | Freezes payouts until `now + freezeDuration` and increments `freezeCount`. `seq` must equal the watcher's next alarm sequence. Reason 1 = INVARIANT, 2 = DATA_UNAVAILABLE (section 11), 3 = MANUAL |
| Resume | `exitgov:resume:v1\nrollup:<contract>\nwatcher:<address>\nfreeze:<freezeCount>` | `resumeQuorum` different watchers end the freeze at once |
| Veto | `exitgov:veto:v1\nrollup:<contract>\nwatcher:<address>\nclaim:<id>` | Only while frozen. `resumeQuorum` different watchers drop one queued claim |

One watcher can stop payouts but cannot restart them or remove a claim alone. A compromised watcher can stall exits but cannot take funds. This trades liveness for safety on purpose.

## 15. Bond

`postBond()` adds to the sequencer's bond; anyone may pay. Submissions need `bond >= minBond`. The bond cannot be withdrawn.

## 16. Settlement receipts

Two kinds of receipt, each a JSON file the verifier checks against the chain:

- **Account receipt.** A batch header, the sequencer's public key and signature, and an account leaf with its 160 siblings. It shows the account's balance and nonce in that batch.
- **Payout receipt.** A batch header, the sequencer's public key and signature, and a transition opening with its proof. It shows a payout of an amount to an address.

The verifier rebuilds the batch text and checks the signature offline; checks that the key is the contract's bound sequencer key; checks that the batch is live, unchanged and final; and checks the proof against the header. It refuses a batch that is not final, and any mismatch.

## 17. Account data from the services

The sequencer and the watchtowers hold every account's balance and proofs. They answer for an account only after it signs in:

```
exitgov:signin:v1
rollup:<contract>
account:<address>
expires:<unix seconds>
```

The signature must verify under the account's registered ML-DSA-87 key, and `expires` must be in the future and at most 24 hours ahead. A service that accepts it returns a session token that is valid until `expires`. Whatever needs no sign-in is public: watchtower status, the board, relaying signed messages.

## 18. Parameters

| Parameter | Main deployment | Drill deployment |
|---|---|---|
| `chainIdString` | `qorechain-diana` | `qorechain-diana` |
| `challengePeriod` | 3,600 s | 300 s |
| `slowPeriod` | 86,400 s | 900 s |
| `revealWindow` | 1,800 s | 300 s |
| `freezeDuration` | 21,600 s | 600 s |
| `inclusionDelay` | 600 s | 120 s |
| `hatchDelay` | 7,200 s | 600 s |
| `burstBps` | 200 (2% of escrow) | 200 |
| `refillBpsPerHour` | 2,000 (20% of escrow per hour) | 2,000 |
| `budgetFloor` | 10 QOR | 5 QOR |
| `minBond` | 5 QOR | 1 QOR |
| `minDeposit` | 1 QOR | 0.1 QOR |
| `minExit` | 0.1 QOR | 0.01 QOR |
| `maxTxsPerBatch` | 16 | 16 |
| `resumeQuorum` | the number of watchers | the number of watchers |

`maxTxsPerBatch` stays at 16 because the public RPC caps `eth_call` and `eth_estimateGas` at 5,000,000 gas (`evidence/2026-11-20-rpc-gas-cap.txt`), and a batch must be simulated before it is sent.

## 19. Not covered in version 2

- Hiding payments from the sequencer, the watchers and the auditor. That needs zero-knowledge proofs, and the practical one on this chain, Groth16, is not post-quantum.
- Rotating a bound key.
- Deposits to a sealed recipient.
- Withdrawing the bond.
- Mainnet. The precompiles are inactive there.
