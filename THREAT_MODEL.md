# Threat model

What Exit Governor version 2 protects, whom it trusts for what, and what each attack achieves against the deployed design. "Measured" points to a row in [EVIDENCE.md](EVIDENCE.md). The design is in [SPEC.md](SPEC.md).

## What is protected

1. QOR held in the `ExitGovernor` escrow.
2. Each account's balance inside the rollup, and the books: the QOR in accounts plus the QOR sent out always equals the QOR deposited.
3. The content of batches: who paid whom, and how much. On chain there are only hashes and sealed bytes. A payout is public when it is claimed: its destination and amount, but not the account that paid.
4. Each account's balance at the services: shown only to the account itself, after it signs in.
5. The ability to leave: an exit the sequencer ignores, and a rollup whose sequencer has stopped.

## Who is trusted for what

| Party | Trusted for | Not trusted for |
|---|---|---|
| QoreChain consensus | Ordering and including transactions; running `pqcVerify` and `pqcKeyStatus` correctly | Nothing more. Its validators sign with ed25519, which is classical |
| Sequencer | Including transactions promptly | Correctness: every batch is checkable, and a wrong one costs its whole bond. Liveness for exits: a forced exit goes past it, and if it stops, the escape hatch opens |
| Watchers (2, run by the team) | Being online within the challenge window; vouching only for batches they replayed; not abusing the freeze | Moving funds. They cannot: claims pay the destination the user signed, hatch exits pay the account itself, refunds pay the depositor |
| Auditor | Nothing on chain. It can read every batch, by design, and may vouch for one | |
| The web page and its server | Showing the page's real code | The state it shows. Balances, events and finality are read from the chain; receipts are checked in the browser, and a wrong proof from a watchtower fails that check |
| Users | Their own keys | |

The safety of anything beyond the exit budget rests on **at least one honest watcher reacting within the challenge window**: one hour for a batch someone vouched for, a day for one nobody did. That is the base assumption of every optimistic rollup. The budget is there for when it fails.

## Attacks

| Attack | What happens |
|---|---|
| Forge the sequencer's batch signature, including with a quantum computer | Refused. The contract checks ML-DSA-87 with `pqcVerify` against the key it bound, with proven possession, at deployment |
| Forge a user's transaction | Needs the user's ML-DSA-87 key. A batch with a forged transaction is rejected, because the fraud proof re-checks the signature on chain |
| Replay a signature on another chain or deployment | Refused. Every signed text names the contract, and the signing prefix names the chain |
| Mint QOR by inflating the totals | Refused on submission: a batch whose QOR in accounts plus QOR sent out differs from the QOR deposited reverts with `Unbalanced`. **Measured:** row 46 |
| Mint QOR inside the accounts root, with totals that balance | The contract accepts the batch, and anyone can prove it wrong by re-running the transition. **Measured:** a minting batch signed with the real key was proven wrong and the bond slashed (rows 38 and 39; version 1, rows 16 and 17: 5 blocks, 7 s) |
| Redirect a payout to another address | Each transition records the payout's destination and amount, and a fraud proof re-derives them from the signed exit (reason 9). **Measured:** caught 6 blocks (8 s) after the batch landed (rows 41 and 42) |
| Sequencer key stolen, or the operator lies | The attacker can sign batches, and every wrong one can be proven wrong. If no watcher acts, see "Loss bound" |
| A watcher vouches for a wrong batch | The batch's window shortens from a day to an hour; it is still open to fraud proofs from anyone for that hour. A watcher's attestation never skips the window. **Measured:** a batch nobody vouched for was still not final past the short window (row 38) |
| Sequencer withholds batch data or seals garbage | A watcher that cannot read a batch nobody vouched for raises a signed alarm. That freezes payouts and demands a reveal within the reveal window; without one, anyone rejects the batch and the bond is slashed. **Measured:** the sequencer answered a demand 4 blocks later (row 44) |
| A watcher forces a batch public | Only for a batch nobody vouched for. An attestation shows that someone could read the batch, so one watcher's alarm about it freezes payouts but demands nothing. **Measured:** row 43. **The trade-off:** if the sequencer and an attester collude to hide a wrong batch from an honest watcher, that watcher can no longer force a reveal and prove fraud. It can still freeze payouts, renew the freeze, and veto claims only with every watcher, so the collusion ends in a frozen bridge, not a drained one |
| Sequencer commits data that does not match its transitions | `challengeData` rebuilds the transitions from the revealed or decrypted plaintext and rejects the batch |
| Sequencer censors a user | The user signs the exit and anyone, such as a watchtower, queues it on chain, where the contract checks the signature. A batch may not leave an inbox entry waiting past the inclusion delay: once one is overdue, the next batch must be inbox entries only. **Measured:** a forced exit taken 10 s after it was queued (row 36) |
| Sequencer stops | Once an inbox entry has waited past the hatch delay and every batch is final, anyone opens the escape hatch. Each account then leaves with its whole balance in the last batch's state, paid to itself, and deposits no batch took are refunded. All of it goes through the budget. Exits from final batches stay claimable |
| Watcher offline | A wrong batch nobody vouched for waits a day, so an offline watcher has longer to come back. A wrong batch that a watcher vouched for and the other did not catch finalizes in an hour. Exits from it leave no faster than the budget. **Measured:** the public RPC both watchers read from refused all their requests for 6 minutes and then 3 (row 29); a watcher on its own node avoids that dependency |
| Two watchers race with the same proof | The second reverts and wastes gas. Watchers after the first wait their turn and send only if the batch is still live. **Measured:** row 40, fixed in row 42 |
| A service's classical key stolen | The services' EVM windows admit calls to the version 2 rollups only, within a value cap. Through the EVM lane the thief can do what the contract allows that address; batches, attestations, alarms and resumes still need the service's ML-DSA-87 key |
| Watcher compromised | It can freeze payouts for the freeze duration and renew it, vouch for a wrong batch (above), and force a reveal of a batch nobody vouched for. It cannot move funds, resume, or drop a claim alone; those need every watcher. With a 2-of-2 quorum, one compromised watcher can stall exits indefinitely. This trades liveness for safety, on purpose |
| Read someone's balance from the services | Refused without a session for that account, which needs a sign-in text signed with its registered ML-DSA-87 key, valid at most 24 hours. **Measured:** row 47. The watchers and the auditor can read every batch; the sequencer sees every transaction |
| Link a payout to its sender | A claim shows the batch, the position, the destination and the amount. In a batch with few transactions, timing and amounts can still link a payout to an account that recently had that much |
| False challenges | A challenge that proves nothing reverts and costs only the challenger's gas. A challenger's own bad data (a wrong key, a proof that does not open) also reverts and never counts against the sequencer |
| Starving a challenge of gas so a decode "fails" | `challengeData` reverts when the decode ran out of gas instead of ruling fraud |
| An inactive or broken precompile | Any answer from `pqcVerify` that is not exactly 32 bytes reverts. On diana, malformed inputs return a clean `false` (row 1). An inactive precompile cannot make an honest batch look fraudulent, or a forged one look valid |
| A payout recipient that refuses QOR, to block the queue | Its payment is credited for it to withdraw later, and the queue moves on |
| Reentrancy through a payout or a challenge reward | Guarded, with state written before the transfer and a 30,000-gas stipend |
| A user rotates their key in the x/pqc registry | Their rollup transactions stop verifying, because the contract keeps the key it bound first. They can still leave through the hatch if the rollup closes; otherwise rotation is not supported |
| A quantum attacker with a user's classical key | EVM transactions are signed with secp256k1 inside an EVM window. Such an attacker could send EVM transactions as the user while a window is open: deposit their QOR, or relay claims that pay the destinations the user signed. They could not sign rollup transfers, exits, forced exits or sign-ins, which all need ML-DSA-87 |
| A quantum attacker against validators' ed25519 | Out of scope. Forging consensus would break every application on QoreChain, this one included |

## Loss bound

If a wrong batch finalizes because no watcher acted, the most that can leave before a freeze is:

```
burst + refill rate x time to freeze = base x (2% + 20%/hour x t),  base = max(escrow, 10 QOR)
```

- **With the measured reaction time:** the drills were caught in 7 s and 8 s (version 1 row 17, row 42). For t = 8 s that is about **2.04% of the base**.
- **Without any watcher:** the budget only slows the drain, to 20% of the base per hour.
- **The floor.** Below 10 QOR of escrow, the budget treats the escrow as 10 QOR, so a small escrow drains faster in proportion. Without the floor, the hatch could never pay out the last claims (SPEC section 12).

This is arithmetic on the deployed parameters. Only the reaction times are measurements.

## What is not post-quantum

- **EVM transactions:** signed with secp256k1 (see above).
- **Consensus:** validators sign with ed25519.
- **Hashing:** keccak-256 (state tree, transactions, commitments). Grover's algorithm leaves it about 128-bit preimage resistance, which is the margin hash-based roadmaps also rely on.
- **Sealing:** QoreSeal's ML-KEM-1024 alone. Recipients publish no X25519 key, so the envelopes use QoreSeal's explicit `mlkem` mode.
- **Sessions:** a sign-in is checked with ML-DSA-87, but the session token then travels over whatever transport the service runs on.

## What this does not prove

- **That watchers will be online.** Both are run by the team. A watcher must be a recipient of the sealed data, so watching is not open to anyone without a key.
- **That the parameters are right for real value.** The bond is 5 QOR, and the 2% / 20%-per-hour budget, the 10 QOR floor and the 6-hour freeze are set to show the mechanism on testnet.
- **That the code is correct beyond its tests.** It has not been audited.
- **That any of this works on mainnet,** where the precompiles are inactive.

## Operational findings

- **Gas.** The chain charges at least half of a transaction's gas limit, whatever it uses (row 32). Services set limits close to the real cost.
- **One window per account.** Opening an EVM window replaces the last one. Services that share an account across deployments open it for all version 2 rollups, or they keep replacing each other's.
- **The services use one public RPC,** whose outages are listed in row 29.
