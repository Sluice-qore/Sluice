# Sluice

A payments rollup on QoreChain with post-quantum signatures. Money leaves it slowly enough for a watcher to stop a theft, and a stolen key can only take what its owner allowed.

A sluice is a gate that lets water out at a set rate and can be shut at once, and that's what this does with money. Bridges and rollups have lost far more through unchecked exits than through broken signatures, so Sluice limits the way out at every level, and keeps it open when every operator stops. The project started as Exit Governor, which is why the contracts are `ExitGovernor`, `Operators`, `Adjudicator` and `Hatch`, and the CLI is `exitgov`.

- **Every batch is signed and balanced.** The contract takes a batch only with the active sequencer's ML-DSA-87 signature, and only if its books balance: QOR in accounts plus QOR sent out equals QOR deposited. Anyone can prove a batch wrong during its challenge window. A bonded operator who replayed the batch can vouch for it, and then it's final in an hour; with no vouch it waits a day. A wrong batch costs its signer's bond and its voucher's.
- **No vouch, no payout.** A batch is settled once it's final and a bonded operator other than its signer has vouched for it. Exits are paid only from settled batches, so every QOR that leaves has two bonds behind it, and the escape hatch only opens at a settled batch. A lie that goes final while every watcher is away can't be paid out, through a claim or through the hatch, and it's dropped whenever someone proves it. A vouch locks the voucher's bond for a day.
- **A lie gets repaired, even late.** A settled batch proven wrong is still convicted, and the contract undoes what it did. If a payout lied, it's voided and the payout the exit actually named is queued instead. If the batch lied about the state, it's dropped with every batch after it, the rollup closes at the batch before, and everyone leaves through the hatch with their balance there. If the lie turns up after the rollup has closed, the hatch moves back and the exits taken from the lying state are voided.
- **Stakes grow with the money.** Every operator bonds into an `Operators` contract that the governor creates. The minimum bond is 20% of the escrow, never below a floor, and an operator under it can't sign or vouch until it tops up. Deposits stop once the second-largest bond no longer covers the escrow, so there's always one operator who can sequence and another who can vouch. Half of every slashed bond goes to a reserve that pays for repairs.
- **Withdrawals drain at a fixed pace.** Money leaves through a budget sized to the escrow: 2% can go at once, and it refills at 20% an hour, first come, first served. Any one watcher can freeze payouts with an ML-DSA-87-signed alarm. Lifting the freeze, or dropping a claim, takes all of them.
- **A stolen key gets one hour's cap.** An account can set an hourly spending cap and a guardian, which is another account or a second device that can freeze it but never spend from it. Tightening takes effect at once. Loosening waits a day, and the guardian can cancel it. So a thief with your key takes at most one hour's cap before your guardian freezes the account.
- **The data is sealed with ML-KEM.** Batch data and each deposit's recipient are sealed with ML-KEM-1024 to the operators and the readers, using the keys they published in QoreChain's KEM registry. A reader that can't open a batch signs a demand, and the sequencer has to reveal the data or lose the batch. A payout shows where QOR went, never who sent it. Account leaves are blinded, so a proof doesn't leak a neighbour's balance. The services show an account's data only to that account, after it signs in with its ML-DSA-87 key.
- **A payment can be proven.** Each payment carries a signed reference, so you can pay a request link or a QR code and later prove the payment to anyone, in a browser. The sequencer promises to include each payment by a named batch and time (two minutes when its queue is short), and if it doesn't, its bond pays the payee.
- **A sequencer that stops gets replaced.** Every watcher is also a bonded standby sequencer that follows every batch. If the sequencer leaves a transaction waiting, or its bond falls short, a standby signs a takeover and carries on. A sequencer that went silent pays its replacement a fine of a tenth of the bond floor. A replaced operator gets its bond back a day after it last signed or vouched for a batch, once nothing it signed or vouched for is still open.
- **There's always a way out.** Any signed transaction the sequencer ignores can be forced on chain, a guardian's freeze included. If every operator stops, anyone can open the escape hatch, its own contract `Hatch`, and every account leaves with its balance in the newest vouched batch. An account with a saved receipt needs nobody. One without needs a proof from someone who can read the sealed state (see Limits). The last sequencer's bond pays whoever queues each exit.

There's no admin key. We built Sluice for [Build Before Q-Day](https://build.qorechain.io), Protocol Builders track, and it runs on testnet only. If you're reviewing it, start with [JUDGES.md](JUDGES.md) and `pnpm judge`.

**Try it:** <https://15-252-160-169.sslip.io> is the live page, with the operators' services behind it ([Use it](#use-it)).

## Live on QoreChain testnet

| Deployment | `ExitGovernor` | `Adjudicator` |
|---|---|---|
| Version 7, main: an hour for a vouched-for batch, a day otherwise, a takeover after half an hour | `0xa9f019c5f73d7c6a2b35d909f35d8a7e90d7e331` | `0x3f65ab7b4f4bf0bf2035fc58a4efcf47ded80aa2` |
| Version 7, colluders' drill: every clock in minutes, closed by two convictions on 1 Dec | `0x6e6bc9967d4af43d7ac1fe90666219200088612b` | `0xcea986dbc0030d562d0cbfe8d29b66c9af667624` |
| Version 7, lone liar's drill: every clock in minutes, closed through its hatch on 1 Dec | `0xfdd5f27b4254e96f561fb634e29d1528de097b76` | `0xd6aae433072db3b9d85acead05d0060cf4a76972` |
| Version 6 (tag `v6`), main stopped, drill closed by a conviction | `0x1c3667f5289be2b577d7bbc9135484893a295ff1`, `0x140e383a113c8ed90f8d26bc47711d10c25f6db7` | `0x69cf48db29202e95219e575cff5b050c97e6c0e1`, `0x9ffb08fdd1f5b5c6eb9b09967bd2755651966d79` |
| Version 5 (tag `v5`), main and drill, closed through their hatches | `0x33d8eb0e86b83420b4ee877d2a3581303155b353`, `0xa915abc48c9861adea624cfd3a26ecdc0b18f7ed` | `0x095f6c33165d841b000c1c46b8563f30a5fe47e3`, `0x9c679db09fbba442a34b3d71e96b2da5e33ea37b` |
| Version 4 (tag `v4`), main and drill, closed through their hatches | `0x3d68293cb652af5c9de490a0e514e0b0b2adf752`, `0x101b0ce9d728c7430225e2cfc78de50343e0f85d` | `0x62cb2d944c47c40e9d7762eb7eb830076aafcf08`, `0x4a0a41a9436db43ff4170736d0ac4da6a7d3f7db` |
| Version 3 (tag `v3`), main and drill, closed through their hatches | `0xd9535b1bfef4988fadc68475f236bf14b144eebd`, `0x1a6eb0285cce917be35843714138358acf64579a` | `0xc5681f31a2aa364a18bc07df59010928bd46baa8`, `0x278382035ac1d0e677f0264d7b6b90a5edeaba5d` |
| Version 2 (tag `v2`), main wound down, drill closed through its hatch | `0x0a58b30e71704d427ed06e7a6b9da112299dcad7`, `0x2a668c9d703654327ab9b20e99c16188c989d06b` | `0x20f2b6be153fdcfc28eac631483e8a98759b06ee`, `0x33decd319c48ee8546c730439e0c4bb5687179f8` |
| Version 1 (tag `v1`), wound down | `0x88be752256e55141d13d07b046f26b15b7febdf6` | `0x799af5a2cf32797e5a4da69f65919f95cc11ebba` |

On version 7 we ran two drills alongside the main deployment, and every hash is in [EVIDENCE.md](EVIDENCE.md), rows 105 to 115. In each drill we stopped every watchtower and had the active sequencer's real key sign a lie.

- **A sequencer lying alone.** It minted 3 QOR for itself in a batch nobody vouched for, and the batch went final with nobody watching. The hatch then opened at the newest vouched batch. That dropped the lie, and an honest batch nobody had vouched for, without punishing anyone, and the liar's hatch exit was refused. When the readers came back, they carried alice and bob out with their balances from before the lie, and refunded both deposits the dropped batches had taken or left waiting.
- **Two operators colluding.** One minted 3 QOR for itself and the other vouched for it. Then they put a decoy batch on top, vouched for too. Once both were final the voucher tried to withdraw its bond, and was refused, because a vouch holds a bond for a day. The voucher then convicted its own decoy, which closed the rollup at the lie, and the liar took its hatch exit. Then the readers came back and convicted the lie with the hatch already open, 470 s after it landed. The hatch moved back, and the liar's 3 QOR exit was voided before a single wei of it was paid.
- **Two gaps, found and fixed.** The services' EVM windows listed more contracts than the chain allows, which let a standby take over on both drills. And a watchtower coming back online could have paid a hatch exit from a lying state before its replay convicted the lie.
- **The main deployment** took deposits and a promised payment, and that payment's proof passes every check now that its batch is settled.
- **Hosted.** Main's services moved to a server, and a fresh account used it through the public address alone: it bound its key, deposited, paid and exited, and the hosted watchtowers paid its exit an hour later (rows 114, 115).

Version 7 closes three gaps we found reviewing version 6. We reproduced each one with a test that passed against the version 6 code (see "Changes from version 6" in `SPEC.md`). Version 6 (rows 95 to 100) ran the repairs: a final payout lie that was never paid and got repaired, a final state lie that closed the rollup and carried everyone out, and deposits stopped where the bonds stopped.

Version 5 (rows 84 to 94) ran the stakes and the readers: a voucher slashed along with the liar, a reader's demand answered, a silent sequencer fined, the bond growing with the escrow, a final lie convicted, and the escape hatch, with exits from saved receipts and rewards for whoever queued them. Its drills turned up five gaps, all fixed (rows 88, 90, 92, 93). One skipped vouch held back every later one. A returning watchtower paid a lie's claim seconds before convicting it. Restarted watchtowers stalled re-convicting. The RPC's 128 KiB request limit capped batches at nine signed transfers. And promises ignored the queue.

Version 4 (rows 69 to 81) ran the standby sequencers: a silent sequencer probed and replaced, the first sequencer back as a standby, an unbonded one replaced at once, a proof of payment across a takeover, a bond withdrawn, and three more kinds of lie proven wrong live. Version 3 (rows 56 to 66) ran private deposits, guarded accounts, proofs of payment, promises kept and broken, and the cap drill. Versions 1 and 2 ran the rest (rows 1 to 55): the minting, redirecting and unbalanced drills, attestations and the slow path, the no-forced-reveal rule, sign-in, forced exits, and the escape hatch emptying a rollup. Versions 1 to 5 are wound down through their hatches (rows 67, 68, 82, 83, 101 to 104).

## Use it

The page is at <https://15-252-160-169.sslip.io>. Its board, history and receipt checks read the chain directly. Deposits, payments and exits go to the operators' services behind the same address, each under `/api/<its port>`, which run on one AWS server in Mumbai ([`deploy/`](deploy)).

From the CLI, with a testnet account of your own:

```bash
cd packages/services
npx tsx src/cli.ts keys new me                 # prints its qor1… and 0x… addresses; the mnemonic stays in .keys/
# fund the qor1… address from https://dashboard.qorechain.io/faucet, then:
npx tsx src/cli.ts setup me                    # register its ML-DSA-87 key on QoreChain
npx tsx src/cli.ts window me 2                 # an EVM window for its transactions
npx tsx src/cli.ts bind me                     # bind that key in the rollup contract
npx tsx src/cli.ts deposit me 1                # main's minimum deposit is 1 QOR
export SERVICES=https://15-252-160-169.sslip.io/api
npx tsx src/cli.ts transfer me 0x… 0.2 --ref "invoice 1"    # prints the sequencer's promise
npx tsx src/cli.ts exit me 0x… 0.3             # paid once its batch is final, an hour after a vouch
```

## The six requirements

| Requirement | How | Check |
|---|---|---|
| ML-DSA-signed batches | Every batch must carry the active sequencer's ML-DSA-87 signature over a text naming the chain, the contract and every header field, the batch's time included. The contract checks it with `pqcVerify` against the key it bound from the chain's registry, and records which operator signed. Vouches, takeovers and readers' demands are ML-DSA-87-signed too | EVIDENCE rows 56, 57, 71, 85, 86; `test_submit_*`, `test_takeover_*` |
| Withdrawal | An exit names any destination; once its batch is final and a second bonded operator has vouched for it, the watchtowers claim and pay it through the budget. Any transaction can be forced past the sequencer; a bonded standby takes over a sequencer that stops; the escape hatch pays every balance in the newest vouched batch if every operator stops, from a saved receipt if need be; and a conviction that closes the rollup, or moves the hatch back, pays every balance from the last sound batch. A stolen key's withdrawals are held to the account's cap | EVIDENCE rows 35 to 37, 49, 50, 58, 64, 66 to 68, 71, 74, 82, 83, 94, 97, 98, 108, 110; `test_payout_*`, `test_forcedExit_*`, `test_hatch_*`, `test_cap_*`, `test_takeover_*`, `AfterTheLie.t.sol`, `Vouched.t.sol` |
| Verified settlement receipt | A payout receipt, an account receipt, or a proof of payment: the batch header, the sequencer's signature, that the batch is settled (final, and vouched for by a second bonded operator), a proof, and for a payment the payer's own signature. All checkable without trusting our servers, in the browser or with `exitgov verify`. The key is checked against the operator that signed the batch, so receipts hold across a takeover, and an account receipt is enough to leave through the hatch | EVIDENCE rows 48, 59, 73, 94; `evidence/hatch-receipt-alice-v5-drill.json` |
| Watchtower | Opens each sealed batch with its own ML-KEM key and replays it. An operator's watchtower vouches for it with its bond behind it (never for its own operator's batch), or sends the matching fraud proof, and convicts a settled batch that lied, one lying payout at a time, the hatch open or not; a reader's demands data it cannot open. Each relays forced transactions, answers false promise claims, claims and pays the settled payouts it can account for, and carries every account out through the hatch, paying nothing while the hatch state is not one it verified. With `--standby` it also runs its watcher's standby sequencer | EVIDENCE rows 38 to 45, 60, 62, 71, 74, 85 to 90, 97, 98, 108, 110 |
| ML-KEM data protection | Batch data and each deposit's recipient are sealed with QoreSeal (ML-KEM-1024) to the operators' and readers' registry keys. Only hashes, commitments and sealed bytes go on chain; a vouched-for batch cannot be forced open | EVIDENCE rows 43, 44, 57, 63, 86 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) | |

## Check it yourself

You'll need Node 22+, pnpm and Foundry.

```bash
git clone --recurse-submodules https://github.com/Sluice-qore/Sluice.git && cd Sluice
pnpm install
pnpm judge                                    # the tests, then the live deployments and every cited transaction: PASS or FAIL
pnpm test                                     # 144 contract tests + 17 library tests
LIVE=1 pnpm --filter @exitgov/core test       # one more test checks a signature against the live pqcVerify
cd packages/services
npx tsx src/cli.ts info                       # version 7 main; DEPLOYMENT=diana-v7-drill or diana-v7-alone for the drills
npx tsx src/cli.ts verify ../../evidence/2026-12-01-v7-proof-of-payment.json
```

You can also drop that file on the web page, which checks it in the browser.

The contract and the TypeScript library implement the same [specification](SPEC.md), and a test holds them to it. The library writes `vectors/core-v5.json` with real ML-DSA-87 keys, and `contracts/test/Vectors.t.sol` has the contract rebuild every text and hash from it, replay the same policy arithmetic, accept the library's batch and uphold its fraud proofs.

## Build on it

The governor is also a library. Any contract that holds value for other people can inherit it, and get payouts in order through a budget, post-quantum keys bound from the chain's registry, and watchers who can freeze. [docs/GOVERNOR.md](docs/GOVERNOR.md) walks through an example vault, then shows how to add your own rule to the rollup, fraud proof included, with the spending cap as the worked example.

## The web page

```bash
pnpm --filter @exitgov/web dev                # http://localhost:5173, or ?deployment=diana-v7-drill or diana-v7-alone
```

The page reads the contract straight from the public EVM RPC, so the board and the event history don't depend on any server of ours.

- **Right now** shows the escrow and how much more it can take before the operators have to bond more, the books, what can leave at this moment, whether payouts are frozen, which batches an operator vouched for and when the newest is final, the inbox, which operator is sequencing, every operator's bond against the minimum, the reserve, the readers, the hatch pool, and whether each watchtower agrees with the chain.
- **What happened** lists every event the contract, its operators contract, its promise court and its hatch have emitted, takeovers and their fines, slashes, convictions and their repairs, voided claims, readers' demands and drills among them.
- **Check a receipt** checks a payout, a file, or a proof of payment from a transaction hash and its reference, in the browser. Tick "change one digit" to watch a check fail.
- **Use it with QoreX**: connect and sign in once, then make a private deposit for yourself or anyone, request a payment with a link and a QR code, pay one with a reference and see the sequencer's promise checked, exit to any address, set a cap and a guardian, be someone else's guardian, force an exit, download a proof of payment, and keep your latest account receipt for the hatch.

The page asks the chain which operator is sequencing and sends transactions to that operator's API. Proofs and payouts come from a watchtower. By default the first sequencer is on `localhost:8787`, the operators' watchtowers on `8788` and `8789`, the watchers' standby sequencers on `8790` and `8791`, and the readers' watchtowers on `8792` and `8793` (`8797` to `8803` for the colluders' drill, `8807` to `8813` for the lone liar's). Point a hosted copy elsewhere with `?operators=<address>=<url>,…&watchtowers=<url>,<url>`.

## How it works

```
users ──sign (ML-DSA-87)──► sequencer ──signed batch + ML-KEM-sealed data──► ExitGovernor (QoreChain EVM)
  │   ◄──signed promise──┘                                                     │   ▲   ├─ Operators (bonds)
  └──signed forced tx──► watchtower ◄──────── events, calldata ────────────────┘   │   └─ PromiseCourt
                         opens, replays ── vouch, fraud proof, demand, claims ─────┤
                                        └─ signed alarm (freeze) ──────────────────┘
```

1. A user deposits QOR into `ExitGovernor` with a commitment to the recipient, sealed to the operators and the readers. The deposit joins the inbox.
2. Users sign payments, exits and policy changes in QoreX (`signArbitrary`, from the web page) or with the CLI, and send them to the sequencer. It answers each payment with a signed promise.
3. The sequencer takes the inbox first and opens the deposits. Then it applies the transactions, and each account's rules, to a sparse Merkle tree of blinded accounts, seals the batch, signs the header and submits it. The contract checks the signature, the sequencer's bond, the books and the clock.
4. Each watchtower opens the batch and replays it, and a reader that can't open it demands the data. If the batch is right, a bonded watcher vouches for it and it's final after an hour, or a day if nobody vouches. If it's wrong, a watchtower proves one transition wrong, and the `Adjudicator` re-runs that transition, the user's ML-DSA-87 signature and the account's cap included. The wrong batch and every later one are dropped, and its signer's and voucher's bonds are slashed. A batch proven wrong after it's final costs the same bonds and gets repaired: a lying payout is voided and the right one queued, and a lie about the state drops the batch and every later one and closes the rollup at the batch before.
5. Once a batch is final and a bonded operator other than its signer has vouched for it, its exits are claimed and paid in queue order from the budget, unless a watcher has frozen payouts.
6. If the sequencer ignores a transaction, the user or their guardian signs it and a watchtower queues it on chain. If the sequencer breaks a promise, the payee claims it and the sequencer's bond pays.
7. If the sequencer leaves an inbox entry waiting for half an hour, it's fined, and a bonded watcher signs a takeover and becomes the sequencer, starting from the state it has followed all along. If the sequencer's bond falls short, the takeover doesn't wait. A standby that finds the sequencer's API silent starts that clock with a probe. If every operator stops, the escape hatch opens once an inbox entry has waited two hours, and the last sequencer's bond pays whoever queues the exits.

## Run it

```bash
cd packages/services
npx tsx src/cli.ts keys new sequencer watcher-1 watcher-2 auditor reader-2 alice bob
# fund the sequencer from https://dashboard.qorechain.io/faucet, then:
npx tsx src/cli.ts setup sequencer --kem               # the operators and the readers publish ML-KEM keys
npx tsx src/cli.ts fund sequencer watcher-1 2          # and the others
npx tsx src/cli.ts setup watcher-1 --kem
npx tsx src/cli.ts window sequencer 20 && npx tsx src/cli.ts deploy     # the hatch, then the governor; or DEPLOYMENT=diana-v7-drill ... deploy --drill
npx tsx src/cli.ts window watcher-1 8 && npx tsx src/cli.ts bond watcher-1 watcher-1 5    # each watcher bonds itself
npx tsx src/cli.ts up &                                 # every sequencer, watchtower and standby, restarted if they stop
pnpm --filter @exitgov/web dev &                        # :5173
npx tsx src/cli.ts window alice 4 && npx tsx src/cli.ts deposit alice 2 && npx tsx src/cli.ts deposit alice 1 for bob
npx tsx src/cli.ts policy alice 0.5 bob                 # a cap per hour and a guardian
npx tsx src/cli.ts transfer alice bob 0.25 --ref "invoice 7"    # prints the sequencer's promise
npx tsx src/cli.ts freeze bob alice && npx tsx src/cli.ts unfreeze bob alice
npx tsx src/cli.ts exit bob 0x… 0.5 && npx tsx src/cli.ts force exit bob bob 0.25
npx tsx src/cli.ts payment-receipt <tx hash> "invoice 7" proof.json && npx tsx src/cli.ts verify proof.json
npx tsx src/cli.ts receipt alice <batch> alice.json     # keep it: it is enough to leave through the hatch
npx tsx src/cli.ts drill cap alice bob 0.4             # also mint, redirect, books, end, data, unrevealed, readers, decoy; --vouch watcher-2
npx tsx src/cli.ts claim <batch> 0 --drill             # claim a lie's payout as its signer would
npx tsx src/cli.ts veto <claim>                         # while frozen, both watchers drop it
npx tsx src/cli.ts takeover watcher-1                   # by hand, once the sequencer is silent or unbonded
npx tsx src/cli.ts hatch && npx tsx src/cli.ts hatch-exit alice alice.json
npx tsx src/cli.ts withdraw-bond sequencer              # a day after it was replaced and after its last batch, no claims open
```

## Limits

- **Testnet only.** `pqcVerify` and `pqcKeyStatus` are inactive on QoreChain mainnet, where the contract would refuse every batch.
- **Not every layer is post-quantum.** EVM transactions are signed with secp256k1 inside an EVM window, and QoreChain's validators sign blocks with ed25519. The post-quantum guarantee comes from the ML-DSA-87 checks inside the contract.
- **Leaving through the hatch needs a receipt or a reader.** An account that saved its receipt for the batch the hatch closes at can leave with that alone. Otherwise its hatch exit needs a proof built from the whole state, which is sealed to the three operators and the two readers. If all five are gone, those balances stay in the contract. Today the team holds all five keys.
- **The operators and readers are fixed, and they're ours.** The team runs the first sequencer, both watchers and both readers, and the sets can't change after deployment. Taking over from a silent sequencer needs an inbox entry to have waited half an hour, so a stopped sequencer costs users that long, and a standby only notices one nobody is using by probing its API. Transactions the old sequencer accepted but never batched have to be sent again.
- **Exits wait for a vouch.** While no bonded watcher is online, a batch still goes final after a day, but pays nothing until a second operator vouches for it. If every operator stops, the hatch drops the batches nobody vouched for. Their transfers are undone, but each account leaves with its balance from before them, and their deposits are refunded.
- **Two operators lying together can be paid before they're convicted.** If one signs a batch and the other vouches for it, its payouts can be claimed once it's final and paid at the budget's pace until someone convicts it. The repair comes from the reserve, which holds half of both their bonds, and past that the escrow comes up short. A second conviction of theirs, after their bonds are gone, pays its challenger nothing (row 108).
- **A bond answers for a day.** An operator can take its bond out a day after its last signature or vouch. A lie convicted later costs only the bonds still held.
- **A conviction of the state undoes payments.** It drops the lying batch and every later one, so the payments in them are undone and every account leaves with its balance from before them. An exit from those batches that was already paid stays paid (it took a second operator's vouch), and the reserve covers it as far as it goes. The same goes for a conviction that moves an open hatch back: a hatch exit already paid from the lying state stays paid.
- **A guardian can stall an account.** It can't spend, but a hostile guardian can keep the account frozen and cancel every change its owner makes. Keys can't be replaced, and delegate keys aren't built.
- **Privacy has limits.** The sequencer, the watchers and the readers see every transaction. The public sees who deposited how much, and each claimed payout's destination and amount, and with few users timing can link them. A batch nobody vouched for can be forced open. Sealing uses ML-KEM-1024 alone, because the registry publishes no X25519 key.
- **A promise is only as good as its signer's bond.** A replaced operator may withdraw its bond a day after it was replaced, so a broken promise has to be claimed by then. A kept promise could be paid wrongly only if every operator stayed offline for the whole answer window.
- **Watchers can stall payouts.** A compromised watcher can freeze them for 6 hours at a time, but it can't move funds.
- **Batches hold nine signed transfers.** The public RPC refuses requests over 128 KiB, and each user transaction carries its 4,627-byte ML-DSA-87 signature (row 92). Gas would allow 32 (`contracts/test/Gas.t.sol`), and a batch of inbox entries, which carry no signature, can hold 32.
- **Slashed QOR belongs to nobody.** Half of each slashed bond goes into a reserve that pays for repairs, or into the escrow when a conviction closes the rollup. Whatever the repairs don't use stays in the contract after every balance has left, owned by no account (rows 68, 82, 113).
- **Gas is charged on the limit.** The chain charges at least half of a transaction's gas limit (EVIDENCE row 32).
- **Every service runs on one server.** The operators' and readers' services share one AWS machine that the team runs. If it stops, nothing is sequenced, vouched for or paid until it's back; deposits wait in the inbox, and once one has waited two hours anyone can open the escape hatch.
- **The services use one public RPC,** which refused every request from all three of them twice on 20 Nov (row 29). It also rate-limits by address and refuses many requests at once, so the services read its logs one chunk at a time and back off when refused (row 114).
- **Deposits need an EVM wallet.** QoreX signs the rollup's messages, but a deposit is an EVM transaction from the account itself, inside an EVM window.
- **Not audited.**

## Credits

QoreChain's `@qorechain/sdk`, `@qorechain/qoreseal`, `@qorechain/qoresign` and `@qorechain/evm`; `@noble/post-quantum` and `@noble/hashes`; viem; uqr; Foundry and forge-std. MIT licence.
