# Exit Governor: protocol specification, version 1

Status: draft, 20 Nov 2026. The contract (`contracts/src/ExitGovernor.sol`) and the TypeScript library (`packages/core`) both implement this file. Shared test vectors in `vectors/` keep them from drifting.

## 1. What it is

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react. Execution happens off chain. An EVM contract on QoreChain, `ExitGovernor`, holds the escrow and settles batches. It hands fraud checks to a stateless `Adjudicator` contract:

- it accepts a batch only with a valid ML-DSA-87 signature from the sequencer;
- it lets anyone prove a wrong batch during the challenge window;
- it pays exits first come, first served, through a budget sized to the escrow;
- it lets watchers freeze payouts with ML-DSA-87-signed alarms.

There is no admin key. Every parameter is fixed at deployment.

## 2. Actors

| Actor | Identity | Can do |
|---|---|---|
| User | A QoreChain account (20-byte address) with an ML-DSA-87 key registered on chain with proof of possession | Deposit, sign transfers and exits, claim payouts |
| Sequencer | One account, fixed at deployment, with a registered key and a bond in the contract | Sign batches. Anyone may relay its signed batch |
| Watcher | A fixed set of accounts with registered keys | Sign alarms (freeze), resumes and vetoes. Anyone may relay them |
| Challenger | Anyone | Send a fraud proof. Gets half of the slashed bond |
| Auditor | Holder of an ML-KEM-1024 key | Reads the sealed batch data. Has no on-chain power |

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

The contract verifies with the `pqcVerify` precompile (`0x…0a01`). A call that returns anything other than exactly 32 bytes reverts. This matters because an inactive precompile returns success with empty data, and that must never count as either "valid" or "invalid".

### Key binding

The contract keeps `keyHash[account] = keccak256(pubkey)`. It snapshots the key the first time it sees the account, from the `pqcKeyStatus` precompile (`0x…0a02`). Binding requires `registered == true`, `algorithmId == 1` (ML-DSA-87), `possessionProven == true` and a 2,592-byte key. A binding never changes. Whoever needs a signature checked passes the public key in calldata, and the contract checks it against the bound hash. Key rotation is not supported in version 1.

Binding happens:

- in the constructor, for the sequencer and every watcher;
- in `deposit()`, for the depositor;
- in `bindKey(account)`, which anyone may call for any account.

## 5. Rollup state

The state is a sparse Merkle tree of depth 160, keyed by the account address.

```
leaf(account) = 0x00…00                                   if balance == 0, nonce == 0 and exitTotal == 0
              = keccak256(abi.encodePacked("EG.acct.v1", address account, uint256 balance, uint64 nonce, uint256 exitTotal))
H(a, b)       = 0x00…00 if a == 0 and b == 0, else keccak256(a || b)
```

To compute a root from a leaf and 160 siblings (`siblings[0]` is next to the leaf), start with `node = leaf`. For each level `l` from 0 to 159, let `bit = (uint160(account) >> l) & 1`. If `bit == 0`, set `node = H(node, siblings[l])`; otherwise set `node = H(siblings[l], node)`. The final `node` is the root.

The empty state has root `0x00…00`. `exitTotal` is the total the account has ever moved out of the rollup with exit transactions. It only grows.

## 6. Transactions

| Kind | Code | Signed by | Effect |
|---|---|---|---|
| DEPOSIT | 1 | nobody (comes from the contract's deposit queue) | `to.balance += amount` |
| TRANSFER | 2 | `from` | `from.balance -= amount`, `from.nonce += 1`, `to.balance += amount` |
| EXIT | 3 | `from` | `from.balance -= amount`, `from.nonce += 1`, `from.exitTotal += amount` |

Signed data for a transfer:

```
exitgov:tx:v1
rollup:<contract>
kind:transfer
from:<address>
to:<address>
amount:<wei>
nonce:<n>
```

Signed data for an exit:

```
exitgov:tx:v1
rollup:<contract>
kind:exit
from:<address>
amount:<wei>
nonce:<n>
```

Transaction hashes:

```
DEPOSIT:          keccak256(abi.encodePacked("EG.dep.v1", uint64 depositIndex, address to, uint256 amount))
TRANSFER or EXIT: keccak256(abi.encodePacked("EG.utx.v1", keccak256(data), keccak256(signature)))
```

### Validity

A batch has `nDep = depositsEnd - depositsStart` deposits. They must be its first `nDep` transitions, in queue order. Transition `i` is valid only if every rule for its kind holds:

- **DEPOSIT:**
  - `i < nDep`;
  - `depositIndex == depositsStart + i`;
  - `to` and `amount` equal the queue entry.
- **TRANSFER:**
  - `i >= nDep`;
  - `from != to` and `to != 0`;
  - `amount > 0` and `amount % 10^12 == 0`;
  - `nonce == from.nonce`;
  - `amount <= from.balance`;
  - `from` has a bound key;
  - the signature verifies under that key.
- **EXIT:** the same rules as a transfer, without the `to` rules.

A batch that contains an invalid transition is fraudulent. The sequencer must leave invalid transactions out.

## 7. Batches

| Field | Meaning |
|---|---|
| `index` | Next batch number (equals the number of live batches) |
| `prevRoot` | Must equal the post root of the previous live batch, or `0x00…00` for the first |
| `postRoot` | State root after all transitions |
| `transitionsRoot` | Merkle root of the transition leaves (below) |
| `txCount` | Number of transitions, 1 to `maxTxsPerBatch` |
| `depositsStart`, `depositsEnd` | Deposit queue range consumed. `depositsStart` must equal the previous live batch's `depositsEnd` (0 for the first), and `depositsEnd <= depositCount`. Also `nDep <= txCount` |
| `dataHash` | `keccak256` of the sealed payload bytes passed in the same call |
| `plaintextHash` | `keccak256(abi.encodePacked("EG.plain.v1", bytes32 salt, plaintext))` |

The sequencer signs:

```
exitgov:batch:v1
rollup:<contract>
index:<n>
prev:<bytes32>
post:<bytes32>
transitions:<bytes32>
txs:<n>
deposits:<start>..<end>
data:<bytes32>
plain:<bytes32>
```

### Transition tree

```
transitionLeaf(i) = keccak256(abi.encodePacked("EG.tr.v1", uint32 i, bytes32 txHash, bytes32 preRoot, bytes32 postRoot))
```

Pad the leaves with `0x00…00` up to `2^d` entries, where `d = ceil(log2(txCount))` (`d = 0` when there is one transition). Each internal node is `keccak256(left || right)`. A proof is `d` siblings from the leaf level up, read with the index bits from least significant.

The chain of transitions must be consistent: transition 0 starts at `prevRoot`, each transition starts where the previous one ended, and the last ends at `postRoot`.

### Data

- **Plaintext.** `abi.encode(PlainTransition[])`, where `PlainTransition = (uint8 kind, address from, address to, uint256 amount, uint64 nonce, uint64 depositIndex, bytes signature, bytes32 preRoot, bytes32 postRoot)`. For a deposit, `from` is zero and `nonce` and `signature` are empty. For a transfer or exit, `depositIndex` is 0.
- **Sealed payload.** A QoreSeal envelope (ML-KEM-1024 + X25519 hybrid) of `salt || plaintext`, to every watcher and the auditor, with purpose `exitgov-batch:<contract>:<index>`. It is passed as calldata to `submitBatch`. The contract stores only its hash.

## 8. Finality

Batch `b` is final when all three hold:

1. `block.timestamp >= submittedAt + challengePeriod`;
2. no reveal is pending on `b` (section 10);
3. no earlier batch is still blocked by a pending reveal.

Only final batches can back an exit claim.

## 9. Fraud proofs

Anyone may challenge a live batch that is not final yet. A failed challenge reverts. An upheld challenge does four things:

- deletes the batch and every later batch;
- resets the head to the batch's `prevRoot` and `depositsStart`;
- slashes the sequencer's whole bond: half to the challenger, half added to the escrow;
- leaves the sequencer unable to submit until its bond is topped up.

| Function | Proves |
|---|---|
| `challengeTransition` | The challenger opens transition `i` against `transitionsRoot` and supplies the transaction and the account proofs. The contract re-executes it. The batch is fraudulent if the transaction breaks a rule in section 6 or the computed post root differs from the claimed one. If the challenger's own proofs or public key do not check out, the call reverts. An inactive precompile also reverts the call; it never counts as fraud |
| `challengeLink` | One of: transition 0 does not start at `prevRoot`; the last transition does not end at `postRoot`; transition `i` does not start where `i - 1` ended; or a leaf inside `txCount` is empty |
| `challengeData` | The revealed plaintext (with its salt) hashes to `plaintextHash` but does not rebuild `transitionsRoot` and `txCount` |
| `rejectUnrevealed` | A reveal was demanded and its deadline passed without one |

For a transfer, the challenger supplies the `from` proof against the pre root. It also supplies the `to` proof against the intermediate root, after the `from` update.

## 10. Data availability and key availability

Watchers decrypt each sealed payload. If a watcher cannot decrypt it, or the plaintext does not match the batch, it raises an alarm with reason `DATA_UNAVAILABLE`. That freezes payouts (section 12). If the batch is not final, the alarm also starts a reveal obligation: the sequencer must call `revealPlaintext(b, salt, plaintext)` within `revealWindow`. The batch and every later one cannot finalize until it does. If the deadline passes, anyone can call `rejectUnrevealed(b)`.

A reveal makes that batch public. Confidentiality therefore holds only while the sequencer and the watchers behave. This is stated in the threat model.

## 11. Exits

1. The user signs an EXIT transaction, and a batch includes it.
2. Once the batch is final, anyone calls `claimExit(account, b, balance, nonce, exitTotal, siblings)`. The contract checks the account leaf against batch `b`'s post root. It queues `exitTotal - claimedTotal[account]` and sets `claimedTotal[account] = exitTotal`.
3. Anyone calls `processQueue(maxSteps)`. While payouts are not frozen, it pays queued claims in order from the budget, partially if needed. A claim keeps its place until it is fully paid. Payment goes to the account's own address. If a payment fails, the amount is credited to `owed[account]` for `withdrawOwed()`, so one recipient cannot block the queue.

The budget is a token bucket over the escrow:

```
capacity = escrow * burstBps / 10000
refill   = escrow * refillBpsPerHour / 10000 per hour, accrued per second
tokens   = min(capacity, tokens + refill * elapsed)
```

The bucket starts empty. Places in the queue go by arrival, never by fee.

## 12. Watchers

| Message | Signed data | Effect |
|---|---|---|
| Alarm | `exitgov:alarm:v1\nrollup:<contract>\nwatcher:<address>\nbatch:<n>\nreason:<n>\nseq:<n>` | Freezes payouts until `now + freezeDuration` and increments `freezeCount`. `seq` must equal the watcher's next alarm sequence. Reason 1 = INVARIANT, 2 = DATA_UNAVAILABLE (also starts a reveal obligation), 3 = MANUAL |
| Resume | `exitgov:resume:v1\nrollup:<contract>\nwatcher:<address>\nfreeze:<freezeCount>` | `resumeQuorum` different watchers end the freeze at once |
| Veto | `exitgov:veto:v1\nrollup:<contract>\nwatcher:<address>\nclaim:<id>` | Only while frozen. `resumeQuorum` different watchers drop one queued claim. The account cannot re-claim that amount |

One watcher can stop payouts but cannot restart them or remove a claim alone. A compromised watcher can therefore stall exits but cannot take funds. This is a deliberate trade of liveness for safety, and the threat model says so.

## 13. Bond

`postBond()` adds to the sequencer's bond; anyone may pay. Submissions need `bond >= minBond`. The bond cannot be withdrawn in version 1.

## 14. Settlement receipt

The receipt is a JSON file with these parts:

- the rollup contract and both chain ids;
- the batch header fields, the sequencer's public key and ML-DSA-87 signature, and the submission transaction;
- the finality time;
- the account leaf with its 160 siblings;
- the claim id and the payout transactions.

The verifier checks the following:

- **Signature.** It rebuilds the batch text from the fields and checks the signature offline. It also checks that the key hash equals the contract's bound sequencer key, read on chain.
- **State.** It checks the account proof against the post root.
- **Chain.** It checks that the batch is live, unchanged and final, reading the chain at two RPC endpoints when given two.
- **Refusals.** It refuses a batch that is not final. It refuses any mismatch.

## 15. Parameters

| Parameter | Testnet value |
|---|---|
| `chainIdString` | `qorechain-diana` |
| `challengePeriod` | 3,600 s |
| `revealWindow` | 1,800 s |
| `freezeDuration` | 21,600 s |
| `burstBps` | 200 (2% of escrow) |
| `refillBpsPerHour` | 2,000 (20% of escrow per hour) |
| `minBond` | 5 QOR |
| `minDeposit` | 1 QOR |
| `maxTxsPerBatch` | 16. The public RPC caps `eth_call` and `eth_estimateGas` at 5,000,000 gas (`evidence/2026-11-20-rpc-gas-cap.txt`). A 16-transaction batch costs about 2.3M gas to submit; 32 transactions would come close to the cap (`contracts/test/Gas.t.sol`) |
| `resumeQuorum` | equal to the number of watchers |

## 16. Not covered in version 1

- An escape hatch if the sequencer stops. This is planned.
- Rotating a bound key.
- Forced inclusion of transactions.
- Withdrawing the bond.
- Mainnet. The precompiles are inactive there.
