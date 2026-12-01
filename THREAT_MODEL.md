# Threat model

What Exit Governor version 7 protects, whom it trusts for what, and what each attack achieves against the deployed design. "Measured" points to a row in [EVIDENCE.md](EVIDENCE.md). The design is in [SPEC.md](SPEC.md).

## What is protected

1. QOR held in the `ExitGovernor` escrow.
2. Each account's balance inside the rollup, and the books: the QOR in accounts plus the QOR sent out always equals the QOR deposited.
3. Each account against its own stolen key: what can leave per hour, and who can freeze it.
4. The content of batches: who paid whom, and how much. On chain there are only hashes and sealed bytes. A deposit shows who deposited how much, but not for whom. A payout is public when it is claimed: its destination and amount, but not the account that paid.
5. Each account's balance at the services: shown only to the account itself, after it signs in.
6. A payee's money when the sequencer breaks its promise to include a payment.
7. The ability to leave: any transaction the sequencer ignores, and a rollup whose sequencer has stopped.
8. The ability to keep paying: a sequencer that stops or cheats is replaced by a bonded standby, from the state the standby followed all along.

## Who is trusted for what

| Party | Trusted for | Not trusted for |
|---|---|---|
| QoreChain consensus | Ordering and including transactions; running `pqcVerify` and `pqcKeyStatus` correctly | Nothing more. Its validators sign with ed25519, which is classical |
| The active sequencer (one operator at a time) | Including transactions promptly | Correctness: every batch is checkable, and a wrong one costs its signer's whole bond, at least 20% of the escrow, even once the batch is final. Its promises: a broken one is paid from its bond. Liveness: any transaction can be forced past it; if it leaves one waiting for the takeover delay it is fined and replaced, and if its bond falls short it is replaced at once; if every operator stops, the escape hatch opens |
| Watchers (2, run by the team), each also a standby operator | Being online within the challenge window; vouching only for batches they replayed; not abusing the freeze; standing by to take over | Moving funds. They cannot: claims pay the destination the user signed, hatch exits pay the account itself, refunds pay the depositor. Taking over a working sequencer: the contract allows a takeover only from a silent or unbonded one. Vouching for their own batches: refused. Vouching carelessly: a wrong batch costs its voucher's bond as well as its signer's |
| Readers (2, run by the team: the auditor and reader-2) | Nothing on chain but their demands. They can read every batch and deposit, by design; a reader that cannot open a batch signs a demand for its data | Vouching, sequencing or freezing payouts: refused, and a demand only starts the reveal clock (`test_attest_aReaderCannotVouch`) |
| A guardian | Freezing the account it guards when its key is stolen, and not freezing it otherwise | Spending: it cannot move the account's balance or change its cap |
| The web page and its server | Showing the page's real code | The state it shows. Balances, events and finality are read from the chain; receipts and promises are checked in the browser, and a wrong proof from a watchtower fails that check |
| Users | Their own keys | |

The safety of anything beyond the exit budget rests on **at least one honest watcher reacting within the challenge window**: one hour for a batch someone vouched for, a day for one nobody did. That is the base assumption of every optimistic rollup. The budget is there for when it fails, and so are the rules of versions 6 and 7: a batch is settled only once it is final and a second bonded operator has vouched for it, and only a settled batch pays out or becomes the hatch state; a batch nobody vouched for is dropped whenever it is proven wrong; and a settled batch proven wrong later still costs its signer and voucher their bonds, and is repaired, even after the hatch has opened.

## Attacks

### On batches

| Attack | What happens |
|---|---|
| Forge the sequencer's batch signature, including with a quantum computer | Refused. The contract checks ML-DSA-87 with `pqcVerify` against the key it bound, with proven possession, at deployment |
| Forge a user's transaction | Needs the user's ML-DSA-87 key. A batch with a forged transaction is rejected, because the fraud proof re-checks the signature on chain |
| Replay a signature on another chain or deployment | Refused. Every signed text names the contract, and the signing prefix names the chain |
| Mint QOR by inflating the totals | Refused on submission: a batch whose QOR in accounts plus QOR sent out differs from the QOR deposited reverts with `Unbalanced`. **Measured:** row 46 |
| Mint QOR inside the accounts root, with totals that balance | The contract accepts the batch, and anyone can prove it wrong by re-running the transition. **Measured:** rows 38 and 39 |
| Redirect a payout to another address | Each transition records the payout's destination and amount, and a fraud proof re-derives them from the signed exit (reason 9). **Measured:** 6 blocks (8 s), rows 41 and 42 |
| Sequencer key stolen, or the operator lies | The attacker can sign batches, and every wrong one can be proven wrong. If no watcher acts, see "Loss bound" |
| A watcher vouches for a wrong batch | The batch's window shortens from a day to an hour; it is still open to fraud proofs from anyone for that hour, and a proof slashes the voucher's bond with the signer's. The vouch also lets the batch's exits be claimed once it is final, so a voucher that lies with the signer is the one case where a lie can be paid; see the next rows. **Measured:** a batch nobody vouched for was still not final past the short window (row 38); a minting batch watcher-2 vouched for was proven wrong 9 s after it landed, and both bonds were slashed (row 85) |
| A wrong batch goes final because every watchtower was away | Nothing leaves for it: nobody vouched for it, so it is never settled and its payouts cannot be claimed. When a watchtower comes back it proves the batch wrong, and the batch and every later one are dropped, however old, and the signer's bond is slashed. **Measured:** in version 6 such a lie's claim was refused as not vouched for (row 97); in version 7, a minting batch nobody vouched for was rejected, not convicted (`test_unvouched_aStateLieIsRejectedHoweverOld`). In version 5, before the vouch rule, a returning watchtower paid such a lie's claim seconds before convicting it (rows 89, 90) |
| The sequencer lies alone, then stops, so the hatch opens at its lie | The hatch opens at the newest vouched batch. The governor drops every batch nobody vouched for first, unpunished, and refunds the deposits they took, so the liar has nothing to exit with. **Measured:** the lie and an honest batch nobody had vouched for were dropped when the hatch opened, and the liar's hatch exit of its minted 3 QOR was refused (row 110). Version 6 opened at the lie (`SPEC.md`, "Changes from version 6") |
| A liar convicts a decoy of its own, to close the rollup at an earlier lie | Alone, it cannot: neither batch is settled, so each is dropped on its own proof and the rollup stays open (`test_unvouched_aDecoyCannotLockInAnEarlierLie`). With a colluding voucher it can close the rollup at its lie, but the lie can still be convicted with the hatch open: the hatch moves back to the batch before it, and hatch exits taken from the lying state are voided. **Measured:** the liar's 3 QOR hatch exit voided before any of it was paid, after a reader's watchtower convicted the lie 470 s after it landed (row 108) |
| Two operators lie together: one signs, the other vouches | The batch is final in an hour and its payouts can be claimed, so the lie is paid at the budget's pace until someone convicts it. The conviction slashes both bonds, each at least 20% of the escrow, and half goes to the reserve: it pays the right payee of a payout lie again, or, when a state lie closes the rollup, moves into the escrow to back the balances. Past the reserve, the escrow is short. The voucher cannot take its bond out first: a vouch holds it for `slowPeriod`. **Tested:** `test_payoutLie_paidByAColludingVoucherIsRepaidFromTheReserve`, `test_stateLie_everyoneLeavesWithTheirBalanceBeforeIt`, `test_vouch_holdsTheBondUntilTheLieIsConvicted`. **Measured:** the colluding voucher's withdrawal refused once both its batches were final (row 107) |
| Sequencer withholds batch data or seals garbage | A watcher that cannot read a batch nobody vouched for raises a signed alarm, which freezes payouts and demands a reveal; a reader that cannot read a batch signs a demand, which demands a reveal without freezing anything. Without a reveal, the watchtowers reject the batch once the reveal window closes, and the signer's bond is slashed. **Measured:** rows 44, 80 and 86 |
| A watcher forces a batch public | Only for a batch nobody vouched for. **Measured:** row 43. **The trade-off:** if the sequencer and an attester collude to hide a wrong batch from an honest watcher, that watcher can no longer force a reveal and prove fraud. It can still freeze payouts and renew the freeze, so the collusion ends in a frozen bridge, not a drained one |
| Sequencer games the batch clock | A batch's time must be at least the last batch's and at most the chain's. The sequencer can hold time back, which only makes caps refill and waiting changes take effect later; it cannot run it ahead |

### On accounts

| Attack | What happens |
|---|---|
| A user's ML-DSA-87 key is stolen | With a spending cap, the thief takes at most the cap's allowance, then the cap per hour. Raising or removing the cap waits a day, and the guardian can cancel it meanwhile; the guardian can also freeze the account at once. Without a cap or a guardian, the thief can take everything, as on any chain. **Measured:** the sequencer refuses a payment over the cap or from a frozen account (row 58), and a batch that includes one anyway is proven wrong (row 62) |
| Sequencer helps a thief past the cap or a freeze | It includes the spend anyway; the fraud proof re-runs the account's policy on chain and rejects the batch. **Measured:** 6 blocks (9 s), row 62 |
| Sequencer ignores a guardian's freeze | The guardian forces it on chain, like an exit. **Measured:** taken 13 s later (row 64) |
| A guardian's key is stolen, or the guardian turns hostile | It can freeze the account and cancel every change the owner makes, so the account's balance can stay stuck in the rollup. It cannot spend it or change the cap. The escape hatch, if the rollup ever closes, pays every balance to its own account whatever its policy. Pick a guardian you trust with this, such as a second device |
| A stranger freezes an account | Refused: a freeze must be signed by the account's guardian. **Measured:** a batch that applies one anyway is proven wrong (`test_guardian_aStrangerCannotFreeze`) |

### On operators

| Attack | What happens |
|---|---|
| An operator stakes too little for the money at risk | The minimum bond is 20% of the escrow, never under the floor, and grows as deposits come in. A sequencer below it cannot sign batches, a watcher below it cannot vouch, and a standby below it cannot take over. **Measured:** the sequencer stopped at 1.1 QOR when a deposit lifted the minimum to 1.12, and went on once it topped up (row 88). In version 5 a slash lifted the minimum past both standbys' bonds, and nobody could replace the slashed sequencer until one topped up (row 90); since version 6 a slash goes to the reserve and leaves the minimum alone, and a standby took over at once (row 97) |
| Someone deposits enough to stop the sequencer | Refused: the escrow takes deposits only until the minimum bond would pass the second-largest operator bond, so one operator can always sequence while another vouches or takes over. Operators widen the room by bonding more. **Measured:** a 2.5 QOR deposit refused with 2 QOR of room, and taken once every operator had bonded 1 QOR more (row 96) |
| A sequencer falls silent and lets its standby do the work | It pays the operator that replaces it a fine of a tenth of the bond floor. **Measured:** 0.1 QOR moved at the takeover (row 87) |
| A standby takes over a sequencer that works | Refused. A takeover needs an inbox entry that has waited `takeoverDelay` (30 minutes on main) or an active sequencer whose bond is below the minimum, plus the new operator's own bond and ML-DSA-87 signature. **Measured:** `test_takeover_needsSomethingWaiting`, `test_takeover_refusals` |
| Two standbys take over one after the other | The second waits: each takeover restarts the silence clock for the new sequencer. The services stagger their attempts, and a takeover signature names the era, so it cannot be replayed later. **Measured:** `test_takeover_theClockRestartsForTheNewSequencer` |
| Someone forces no-ops to provoke a takeover | A forced transaction only starts the clock; a live sequencer takes it in its next batch, seconds later, long before the delay. It costs the sender gas |
| A sequencer that took over cheats | Its batches are checked like anyone's: a fraud proof slashes its own bond, not the others', and another operator may take over at once. **Measured:** watcher-1's lying batch proven wrong 8 s after it landed, and the first sequencer back 18 s after the lie (row 74) |
| The new sequencer vouches for its own batches, to shorten their window | Refused: nobody attests a batch it signed. **Measured:** `test_attest_nobodyVouchesForTheirOwnBatch`; watcher-2, not watcher-1, vouched for watcher-1's batches (row 71) |
| A replaced sequencer keeps signing batches | Refused: only the active operator's key is accepted. **Measured:** `test_takeover_aSilentSequencerIsReplaced` |
| An operator withdraws its bond to escape a fraud proof or a promise | Locked until it has been replaced for `slowPeriod`, it last signed or vouched for a batch `slowPeriod` ago, every batch it signed or vouched for is final, and no claim on its promises is open. A lie convicted after that costs only the bonds still held. **Measured:** refused, then paid 15 minutes after replacement on the drill deployment (row 75); a voucher refused once its batches were final (row 107); `test_withdraw_*` |
| Every operator stops | Nobody can take over, and the escape hatch opens once an inbox entry has waited `hatchDelay`, which is longer than `takeoverDelay`, at the newest vouched batch. Transfers in batches nobody vouched for are undone, and their deposits refunded. The last sequencer's bond becomes a pool that pays whoever queues each hatch exit or refund. Each hatch exit needs the account's own receipt for the batch the hatch closes at, or a proof built from the whole state, which only a reader of the sealed data can build: an operator or a reader, whether or not its services still run. **Measured:** the hatch in rows 49, 50 and 55, with proofs from the watchtowers; with receipts saved before the operators stopped, and its rewards, row 94 |
| Every operator and reader is gone for good, keys and data included | **Partly handled.** Anyone can open the hatch, and an account that saved a receipt for the last batch leaves with it. For the others nobody can build an exit proof, so their balances stay in the contract. The sealed ledger costs this: their exits after a total loss depend on one of five key holders, all of them the team today |

### On deposits and privacy

| Attack | What happens |
|---|---|
| Sequencer credits a deposit to itself or to another account | A credited deposit's transition names the recipient and salt it used; a fraud proof checks them against the commitment on chain. A credit without a matching opening is an invalid transaction, even for a deposit whose opening nobody knows. **Measured:** the library's proof convinces the Adjudicator (`vectors/core-v5.json`, `test_fraud_badOpening`) |
| Sequencer voids deposits to censor them | Void deposits are refunded to the depositor through the queue, so voiding costs nobody their money, and a sequencer that voided readable deposits would be plain to see. **Measured:** a deposit nobody could open, refunded (row 63) |
| Learn whom a deposit was for | The opening is sealed with ML-KEM-1024 to the sequencer, the watchers and the readers. The public sees the depositor, the amount and the time; with few users, timing and amounts can still link a deposit to an account |
| Guess balances from a receipt or a fraud proof | Each account leaf includes a random blind fixed when the leaf is created, so the sibling hashes in a proof cannot be tested against guessed balances |
| Read someone's balance from the services | Refused without a session for that account, which needs a sign-in signed with its registered ML-DSA-87 key, valid at most 24 hours. **Measured:** row 47. The watchers and the readers can read every batch; the sequencer sees every transaction |
| Link a payout to its sender | A claim shows the batch, the position, the destination and the amount. In a batch with few transactions, timing and amounts can still link a payout to an account that recently had that much |

### On promises

| Attack | What happens |
|---|---|
| The sequencer breaks a promise | Anyone holding it claims after its deadline; if nobody shows the payment in a batch the promise allows, the bond pays the payee through the queue. **Measured:** row 61 |
| The bond runs out | A promise is only as good as the bond behind it. The sequencer stops promising when the amounts outstanding reach its bond, and a bond under the minimum stops it from publishing until it tops up (row 61) |
| A payee claims a promise that was kept | Anyone can answer the claim with the payment's opening, and the services do so at once; the claimant pays gas for nothing. **Measured:** answered in 7 s (row 60). The claim is paid wrongly only if every operator stays offline for the whole answer window, an hour on the main deployment |

### On the services and the chain

| Attack | What happens |
|---|---|
| Sequencer censors a user | Any signed transaction can be queued on chain past it, and a batch may not leave an inbox entry waiting past the inclusion delay. **Measured:** rows 36 and 64 |
| Sequencer stops | A bonded watcher takes over once an inbox entry has waited `takeoverDelay`; if nobody uses the rollup, a standby that finds the sequencer's API silent starts that clock with a forced no-op. Transactions the old sequencer accepted but never batched must be sent again. If every operator stops, anyone opens the escape hatch once an inbox entry has waited past the hatch delay and the newest vouched batch is final: each account leaves with its whole balance there, paid to itself, and deposits no vouched batch took are refunded. **Measured:** a takeover 5 minutes 30 seconds after the drill sequencer stopped (row 71); the hatch in rows 49, 50 and 55 |
| Watcher offline | A wrong batch nobody vouched for waits a day, so an offline watcher has longer to come back. **Measured:** the public RPC refused all the services' requests for 6 minutes and then 3 (row 29); a watcher on its own node avoids that |
| Two watchers race with the same proof | Watchers after the first wait their turn and send only if the batch is still live. **Measured:** rows 40, 42 and 62 |
| A service's classical key stolen | The services' EVM windows admit calls to the rollups and promise courts only, within a value cap. Batches, attestations, alarms, promises and takeovers still need the service's ML-DSA-87 key |
| Watcher compromised | It can freeze payouts and renew the freeze, vouch for a wrong batch at the cost of its bond, and force a reveal of a batch nobody vouched for. As an operator it can take over a silent or unbonded sequencer, and then sign wrong batches, which cost it its bond. It cannot move funds, resume, or drop a claim alone. With a 2-of-2 quorum, one compromised watcher can stall exits indefinitely, on purpose |
| False challenges | A challenge that proves nothing reverts and costs only the challenger's gas, and so does a challenger's own bad data. **Measured:** row 81 |
| An inactive or broken precompile | Any answer from `pqcVerify` that is not exactly 32 bytes reverts. On diana, malformed inputs return a clean `false` (row 1) |
| A payout recipient that refuses QOR, to block the queue | Its payment is credited for it to withdraw later, and the queue moves on |
| A quantum attacker with a user's classical key | EVM transactions are signed with secp256k1 inside an EVM window. Such an attacker could deposit the user's QOR or relay claims that pay the destinations the user signed. They could not sign anything in the rollup, which all needs ML-DSA-87 |
| A quantum attacker against validators' ed25519 | Out of scope. Forging consensus would break every application on QoreChain |

## Loss bound

**For the bridge.** If a wrong batch finalizes because no watcher acted, nothing leaves for it: its payouts and the hatch both need a second operator's vouch. If that operator lied too, the most that can leave before a freeze is:

```
burst + refill rate x time to freeze = base x (2% + 20%/hour x t),  base = max(escrow, 10 QOR)
```

With the measured reaction times (7 to 9 s, rows 17, 42 and 62), that is about 2.05% of the base. Without any watcher, the budget only slows the drain, to 20% of the base per hour. Whenever the batch is proven wrong, before or after it is final, its signer loses a bond that was at least 20% of the escrow when it signed, and its voucher loses its own, as long as the bonds are still held: each is held at least a day after its operator's last signature or vouch.

**For an account whose key is stolen.** With a cap `c` and a guardian who freezes within `t` hours, the thief takes at most `c x (1 + t)`. Without a guardian, at most `c` an hour for as long as the owner has not moved the balance out; raising the cap waits a day.

**For users when the sequencer stops.** With a standby online, payments wait at most `takeoverDelay` after the first ignored transaction is forced on chain (30 minutes on main, 4 on the drill deployment), plus, if nobody forces one, the quarter of that delay a standby waits before probing.

This is arithmetic on the deployed parameters. Only the reaction times are measurements.

## What is not post-quantum

- **EVM transactions:** signed with secp256k1 (see above).
- **Consensus:** validators sign with ed25519.
- **Hashing:** keccak-256 (state tree, transactions, commitments). Grover's algorithm leaves it about 128-bit preimage resistance.
- **Sealing:** QoreSeal's ML-KEM-1024 alone, for batches and deposit openings. Recipients publish no X25519 key, so the envelopes use QoreSeal's explicit `mlkem` mode.
- **Sessions:** a sign-in is checked with ML-DSA-87, but the session token then travels over whatever transport the service runs on.

## What this does not prove

- **That someone will be left to build exit proofs.** A hatch exit needs the account's own receipt for the last batch, or one reader of the sealed state: any operator, or a reader.
- **That watchers will be online.** Both are run by the team, and so are the standby sequencers and the readers. A watcher or reader must be a recipient of the sealed data, so watching is not open to anyone without a key, and both sets are fixed at deployment.
- **That the parameters are right for real value.** The bond floor is 5 QOR, rising to 20% of the escrow, and the 2% / 20%-per-hour budget, the 10 QOR floor, the 6-hour freeze, the one-day policy delay and the 30-minute takeover delay are set to show the mechanism on testnet.
- **That the code is correct beyond its tests.** It has not been audited.
- **That any of this works on mainnet,** where the precompiles are inactive.

## Operational findings

- **Gas.** The chain charges at least half of a transaction's gas limit, whatever it uses (row 32). Services set limits close to the real cost.
- **One window per account.** Opening an EVM window replaces the last one. Services that share an account across deployments open it for every rollup and promise court, or they keep replacing each other's.
- **The services use one public RPC,** whose outages are listed in row 29.
- **A cached block number.** viem caches the newest block number for a few seconds, so a service that reads logs up to it can miss the newest block. The sequencer voided two deposits that way before it was fixed (row 70); the void rule refunded both. It now reads the newest block uncached, and a deposit whose log it has not read waits for the next round.
- **The RPC's request limit.** The public RPC refuses any request over 128 KiB, which a signed transaction reaches at about 65,400 bytes of calldata. A full batch of 32 signed transfers is over twice that, so the sequencer drafts every batch under 64,000 bytes: nine signed transfers (row 92).
- **Watchtowers that come back.** A watchtower returning after missing a window catches up on history before it acts. One paid the queue, a lie's claim included, seconds before it convicted the lie, and restarted ones stalled re-convicting a batch already convicted. A watchtower now pays only claims it can account for and reads a conviction from the chain before sending one (row 90).
- **One account, one transaction at a time.** A watcher's watchtower and its standby sequencer run in one process with one transaction queue, so they never send from the same account at once.
