# Exit Governor

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react, and whose accounts a stolen key cannot empty.

Bridges and rollups have lost far more money through unchecked exits than through broken signatures. Exit Governor puts limits on the way out, at every level, and keeps the way out open:

- **Batches.** The contract accepts a batch only with the active sequencer's ML-DSA-87 signature and books that balance: the QOR in accounts plus the QOR sent out must equal the QOR deposited. Anyone can prove a wrong batch during its window. A bonded operator that replayed a batch can vouch for it, which makes it final in an hour; a batch nobody vouched for waits a day. A wrong batch costs its signer's bond and its voucher's.
- **No vouch, no payout.** An exit is paid only from a batch that a bonded operator other than its signer vouched for, so every QOR that leaves has two bonds behind it. A lie that goes final while every watcher is away cannot be paid out.
- **After the lie.** A batch proven wrong after it is final is still convicted, and the contract repairs what it did. A payout that lied is voided and the payout the exit named is queued in its place. A batch that lied about the state is dropped with every batch after it, and the rollup closes at the batch before it: everyone leaves through the hatch with their balance there.
- **Stakes.** Every operator bonds into an `Operators` contract the governor creates. The minimum bond is 20% of the escrow, never less than a floor, so the stake behind the batches keeps pace with the money they move; an operator below it can neither sign batches nor vouch until it tops up. Deposits stop where the second-largest bond stops covering the escrow, so one operator can always sequence while another vouches, and half of every slashed bond goes to a reserve that pays for repairs.
- **The bridge.** Money leaves through a budget sized to the escrow (2% at once, refilling at 20% an hour), first come, first served. A watcher's ML-DSA-87-signed alarm freezes payouts. One watcher can freeze; lifting the freeze or dropping a claim takes all of them.
- **Each account.** An account can set a spending cap per hour and a guardian, another account or a second device, that can freeze it but never spend from it. Tightening is immediate; loosening waits a day, and the guardian can cancel it. A stolen key takes at most one hour's cap before the guardian freezes it.
- **Privacy.** Batch data and each deposit's recipient are sealed with ML-KEM-1024 to the operators and to readers, using the keys they published in QoreChain's KEM registry. A reader that cannot open a batch signs a demand, and the sequencer must reveal the data or lose the batch. A payout shows where QOR goes, never who sent it. Account leaves are blinded, so a proof leaks no neighbour's balance. The services show an account's data only to the account itself, after it signs in with its ML-DSA-87 key.
- **Payments.** A payment carries a signed reference, so a request link or QR code can be paid and the payment proven to anyone, checked in a browser. The sequencer promises to include each payment by a named batch and time, two minutes when its queue is short, and its bond pays the payee if it does not.
- **A sequencer that stops.** Every watcher is also a bonded standby sequencer that follows every batch. If the sequencer leaves a transaction waiting, or its bond falls short, a standby signs a takeover and carries on; a sequencer that fell silent pays its replacement a fine of a tenth of the bond floor. A replaced operator gets its bond back once nothing it signed or vouched for can cost it.
- **The way out.** Any signed transaction the sequencer ignores can be forced on chain, a guardian's freeze included. If every operator stops, anyone can open the escape hatch, and every account can leave with its last final balance: with an account receipt it saved, it needs nobody; without one, it needs a proof from someone who can read the sealed state (see Limits). The last sequencer's bond pays whoever queues each exit. The hatch is its own contract, `Hatch`.

There is no admin key. Built for [Build Before Q-Day](https://build.qorechain.io), Protocol Builders track. Testnet only. Reviewing it? Start with [JUDGES.md](JUDGES.md) and `pnpm judge`.

## Live on QoreChain testnet

| Deployment | `ExitGovernor` | `Adjudicator` |
|---|---|---|
| Version 6, main: an hour for a vouched-for batch, a day otherwise, a takeover after half an hour | `0x1c3667f5289be2b577d7bbc9135484893a295ff1` | `0x69cf48db29202e95219e575cff5b050c97e6c0e1` |
| Version 6, drill: every clock in minutes, closed by a conviction on 22 Nov | `0x140e383a113c8ed90f8d26bc47711d10c25f6db7` | `0x9ffb08fdd1f5b5c6eb9b09967bd2755651966d79` |
| Version 5 (tag `v5`), main and drill, being closed through their hatches | `0x33d8eb0e86b83420b4ee877d2a3581303155b353`, `0xa915abc48c9861adea624cfd3a26ecdc0b18f7ed` | `0x095f6c33165d841b000c1c46b8563f30a5fe47e3`, `0x9c679db09fbba442a34b3d71e96b2da5e33ea37b` |
| Version 4 (tag `v4`), main and drill, being closed through their hatches | `0x3d68293cb652af5c9de490a0e514e0b0b2adf752`, `0x101b0ce9d728c7430225e2cfc78de50343e0f85d` | `0x62cb2d944c47c40e9d7762eb7eb830076aafcf08`, `0x4a0a41a9436db43ff4170736d0ac4da6a7d3f7db` |
| Version 3 (tag `v3`), main and drill, closed through their hatches | `0xd9535b1bfef4988fadc68475f236bf14b144eebd`, `0x1a6eb0285cce917be35843714138358acf64579a` | `0xc5681f31a2aa364a18bc07df59010928bd46baa8`, `0x278382035ac1d0e677f0264d7b6b90a5edeaba5d` |
| Version 2 (tag `v2`), main wound down, drill closed through its hatch | `0x0a58b30e71704d427ed06e7a6b9da112299dcad7`, `0x2a668c9d703654327ab9b20e99c16188c989d06b` | `0x20f2b6be153fdcfc28eac631483e8a98759b06ee`, `0x33decd319c48ee8546c730439e0c4bb5687179f8` |
| Version 1 (tag `v1`), wound down | `0x88be752256e55141d13d07b046f26b15b7febdf6` | `0x799af5a2cf32797e5a4da69f65919f95cc11ebba` |

What has run on version 6, with hashes in [EVIDENCE.md](EVIDENCE.md) (rows 95 to 100):

- **A final payout lie, never paid and repaired.** With every watchtower stopped, the sequencer redirected alice's exit to bob to itself, and the batch went final. Nobody had vouched for it, so its claim was refused. The watchtowers came back and convicted the payout 966 s after it landed; the contract queued bob's payout in place of the lie and paid it. The slash went to the reserve, so a standby replaced the slashed sequencer at once.
- **A final state lie that closed the rollup.** With every watchtower stopped again, the next sequencer signed a batch minting 3 QOR for itself, and it went final. The watchtowers came back and convicted it 1,464 s after it landed; the contract dropped it and opened the hatch at the batch before, and the watchtowers carried everyone out with their balances there, a later deposit refunded.
- **Deposits stopped where the bonds stopped.** A 2.5 QOR deposit refused with 2 QOR of room, and taken once every operator had bonded 1 QOR more.
- **The main deployment:** deposits, a cap and a guardian, a promised payment with its proof of payment, and an exit claimed an hour later, once a second operator had vouched for it.
- **One gap found live and fixed:** four watchtowers paid the queue in the same second, three of them for nothing (row 99).

Version 5 (rows 84 to 94) ran the stakes and the readers: a voucher slashed with the liar, a reader's demand answered, a silent sequencer fined, the bond growing with the escrow, a final lie convicted, and the escape hatch with exits from saved receipts and rewards for queuing them. Its drills found five gaps, all fixed: one skipped vouch held back every later one, a watchtower coming back paid a lie's claim seconds before convicting it, restarted watchtowers stalled re-convicting, the RPC's 128 KiB request limit left batches at nine signed transfers, and promises ignored the queue (rows 88, 90, 92, 93).

Version 4 (rows 69 to 81) ran the standby sequencers: a silent sequencer probed and replaced, the first sequencer back as a standby, an unbonded one replaced at once, a proof of payment across a takeover, a bond withdrawn, and three more kinds of lie proven wrong live. Version 3 (rows 56 to 66) ran private deposits, guarded accounts, proofs of payment, promises kept and broken, and the cap drill. Versions 1 and 2 ran the rest: the minting, redirecting and unbalanced drills, attestations and the slow path, the no-forced-reveal rule, sign-in, forced exits, and the escape hatch emptying a rollup (rows 1 to 55). Versions 1 to 3 have been wound down through their hatches (rows 67, 68, 82, 83); versions 4 and 5 are being closed through theirs, and their queues paid out.

## The six requirements

| Requirement | How | Check |
|---|---|---|
| ML-DSA-signed batches | Every batch must carry the active sequencer's ML-DSA-87 signature over a text naming the chain, the contract and every header field, the batch's time included. The contract checks it with `pqcVerify` against the key it bound from the chain's registry, and records which operator signed. Vouches, takeovers and readers' demands are ML-DSA-87-signed too | EVIDENCE rows 56, 57, 71, 85, 86; `test_submit_*`, `test_takeover_*` |
| Withdrawal | An exit names any destination; once its batch is final and a second bonded operator has vouched for it, the watchtowers claim and pay it through the budget. Any transaction can be forced past the sequencer; a bonded standby takes over a sequencer that stops; the escape hatch pays every balance if every operator stops, from a saved receipt if need be; and a conviction that closes the rollup pays every balance from the last sound batch. A stolen key's withdrawals are held to the account's cap | EVIDENCE rows 35 to 37, 49, 50, 58, 64, 66 to 68, 71, 74, 82, 83, 94, 97, 98; `test_payout_*`, `test_forcedExit_*`, `test_hatch_*`, `test_cap_*`, `test_takeover_*`, `AfterTheLie.t.sol` |
| Verified settlement receipt | A payout receipt, an account receipt, or a proof of payment: the batch header, the sequencer's signature, finality, a proof, and for a payment the payer's own signature. All checkable without trusting our servers, in the browser or with `exitgov verify`. The key is checked against the operator that signed the batch, so receipts hold across a takeover, and an account receipt is enough to leave through the hatch | EVIDENCE rows 48, 59, 73, 94; `evidence/hatch-receipt-alice-v5-drill.json` |
| Watchtower | Opens each sealed batch with its own ML-KEM key and replays it. An operator's watchtower vouches for it with its bond behind it (never for its own operator's batch), or sends the matching fraud proof, and convicts a final batch that lied, one lying payout at a time; a reader's demands data it cannot open. Each relays forced transactions, answers false promise claims, claims and pays the final payouts it can account for, and carries every account out through the hatch when a conviction closes the rollup. With `--standby` it also runs its watcher's standby sequencer | EVIDENCE rows 38 to 45, 60, 62, 71, 74, 85 to 90, 97, 98 |
| ML-KEM data protection | Batch data and each deposit's recipient are sealed with QoreSeal (ML-KEM-1024) to the operators' and readers' registry keys. Only hashes, commitments and sealed bytes go on chain; a vouched-for batch cannot be forced open | EVIDENCE rows 43, 44, 57, 63, 86 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) | |

## Check it yourself

Needs Node 22+, pnpm and Foundry.

```bash
git clone --recurse-submodules <this repo> && cd exit-governor
pnpm install
pnpm judge                                    # the tests, then the live deployments and every cited transaction: PASS or FAIL
pnpm test                                     # 138 contract tests + 17 library tests
LIVE=1 pnpm --filter @exitgov/core test       # one more test checks a signature against the live pqcVerify
cd packages/services
DEPLOYMENT=diana-v6 npx tsx src/cli.ts info
DEPLOYMENT=diana-v6 npx tsx src/cli.ts verify ../../evidence/2026-11-22-v6-proof-of-payment.json
```

The same file can be dropped on the web page, which checks it in the browser.

The contract and the TypeScript library implement the same [specification](SPEC.md). `vectors/core-v5.json` is written by the library with real ML-DSA-87 keys and checked by `contracts/test/Vectors.t.sol`: the contract rebuilds every text and hash, replays the same policy arithmetic, accepts the library's batch, and upholds the library's fraud proofs.

## Build on it

The governor is a library. Any contract that holds value for others can inherit it: payouts in order through a budget, post-quantum keys bound from the chain's registry, and watchers who can freeze. [docs/GOVERNOR.md](docs/GOVERNOR.md) walks through an example vault, and shows how to add your own rule to the rollup, with its fraud proof; the spending cap is the worked example.

## The web page

```bash
pnpm --filter @exitgov/web dev                # http://localhost:5173, or ?deployment=diana-v6-drill
```

It reads the contract straight from the public EVM RPC, so the board and the event history need nothing of ours:

- **Right now:** escrow and how much more it takes before the operators must bond more, the books, what can leave at this moment, payouts frozen or open, which batches an operator vouched for and when the newest is final, the inbox, which operator is the sequencer, every operator's bond against the minimum, the reserve, the readers, the hatch pool, and whether each watchtower agrees with the chain's state.
- **What happened:** every event the contract, its operators contract, its promise court and its hatch have emitted: takeovers and their fines, slashes, convictions and their repairs, voided claims, readers' demands and drills among them.
- **Check a receipt:** a payout, a file, or a proof of payment from a transaction hash and its reference, checked in the browser. "Change one digit" shows a check failing.
- **Use it with QoreX:** connect and sign in once, then make a private deposit for yourself or anyone, request a payment with a link and a QR code, pay one with a reference and see the sequencer's promise checked, exit to any address, set a cap and a guardian, act as a guardian for someone else, force an exit, download a proof of payment, and keep your latest account receipt for the hatch.

The page asks the chain which operator is the sequencer and sends transactions to that operator's API; proofs and payouts come from a watchtower. By default the first sequencer is on `localhost:8787`, the operators' watchtowers on `8788` and `8789`, the watchers' standby sequencers on `8790` and `8791`, and the readers' watchtowers on `8792` and `8793` (`8797` to `8803` for the drill deployment). Point a hosted copy elsewhere with `?operators=<address>=<url>,…&watchtowers=<url>,<url>`.

## How it works

```
users ──sign (ML-DSA-87)──► sequencer ──signed batch + ML-KEM-sealed data──► ExitGovernor (QoreChain EVM)
  │   ◄──signed promise──┘                                                     │   ▲   ├─ Operators (bonds)
  └──signed forced tx──► watchtower ◄──────── events, calldata ────────────────┘   │   └─ PromiseCourt
                         opens, replays ── vouch, fraud proof, demand, claims ─────┤
                                        └─ signed alarm (freeze) ──────────────────┘
```

1. A user deposits QOR into `ExitGovernor` with a commitment to the recipient, sealed to the operators and the readers. It joins the inbox.
2. Users sign payments, exits and policy changes, in QoreX (`signArbitrary`, from the web page) or with the CLI, and send them to the sequencer, which answers a payment with a signed promise.
3. The sequencer takes the inbox first, opens the deposits, applies the transactions and each account's rules to a sparse Merkle tree of blinded accounts, seals the batch, signs the header and submits it. The contract checks the signature, the sequencer's bond, the books and the clock.
4. Each watchtower opens the batch and replays it; a reader that cannot open it demands the data. If it is right, a bonded watcher vouches for it, and it is final after an hour; nobody vouching means a day. If it is wrong, a watchtower proves one transition wrong: the `Adjudicator` re-runs it, the user's ML-DSA-87 signature and the account's cap included. A wrong batch and every later one are dropped, and the bonds of its signer and its voucher are slashed. A batch proven wrong after it is final costs the same bonds, and is repaired: a lying payout is voided and the right one queued, and a lie about the state drops it and every later batch and closes the rollup at the batch before it.
5. Once a batch is final and a bonded operator other than its signer has vouched for it, its exits are claimed and paid in queue order from the budget, unless a watcher has frozen payouts.
6. If the sequencer ignores a transaction, the user or a guardian signs it and a watchtower queues it on chain. If it breaks a promise, the payee claims it and its bond pays.
7. If it leaves an inbox entry waiting for half an hour, it is fined and a bonded watcher signs a takeover and becomes the sequencer, from the state it has followed all along; if its bond falls short, the takeover needs no wait. A standby that finds the sequencer's API silent starts that clock with a probe. If every operator stops, the escape hatch opens once an inbox entry has waited two hours, and the last sequencer's bond pays whoever queues the exits.

## Run it

```bash
cd packages/services
npx tsx src/cli.ts keys new sequencer watcher-1 watcher-2 auditor reader-2 alice bob
# fund the sequencer from https://dashboard.qorechain.io/faucet, then:
npx tsx src/cli.ts setup sequencer --kem               # the operators and the readers publish ML-KEM keys
npx tsx src/cli.ts fund sequencer watcher-1 2          # and the others
npx tsx src/cli.ts setup watcher-1 --kem
npx tsx src/cli.ts window sequencer 20 && npx tsx src/cli.ts deploy     # the hatch, then the governor; or DEPLOYMENT=diana-v6-drill ... deploy --drill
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
npx tsx src/cli.ts drill cap alice bob 0.4             # also mint, redirect, books, end, data, unrevealed, readers; --vouch watcher-2
npx tsx src/cli.ts claim <batch> 0 --drill             # claim a lie's payout as its signer would
npx tsx src/cli.ts veto <claim>                         # while frozen, both watchers drop it
npx tsx src/cli.ts takeover watcher-1                   # by hand, once the sequencer is silent or unbonded
npx tsx src/cli.ts hatch && npx tsx src/cli.ts hatch-exit alice alice.json
npx tsx src/cli.ts withdraw-bond sequencer              # once replaced for a day, its batches final, no claims open
```

## Limits

- **Testnet only.** `pqcVerify` and `pqcKeyStatus` are inactive on QoreChain mainnet, where the contract would refuse every batch.
- **Not every layer is post-quantum.** EVM transactions are signed with secp256k1 inside an EVM window; the post-quantum guarantee comes from the ML-DSA-87 checks inside the contract. QoreChain's validators sign blocks with ed25519.
- **Leaving through the hatch needs a receipt or a reader.** An account that saved its receipt for the batch the hatch closes at can leave with it alone. Otherwise its hatch exit needs a proof built from the whole state, which is sealed to the three operators and the two readers; if all five are gone, those balances stay in the contract. All five keys are held by the team today.
- **The operators and readers are fixed, and ours.** The first sequencer, both watchers and both readers are run by the team, and the sets cannot change after deployment. A takeover of a silent sequencer needs an inbox entry to have waited half an hour, so a stopped sequencer costs users that long, and a standby notices one nobody uses only by probing its API. Transactions the old sequencer accepted but never batched must be sent again.
- **Exits wait for a vouch.** While no bonded watcher is online, a batch still becomes final after a day, but pays nothing until a second operator vouches for it. Until the hatch opens, nobody can claim it.
- **Two operators lying together can be paid before they are convicted.** A batch one signs and the other vouches for can be claimed once final and paid at the budget's pace until someone convicts it. The repair is paid from the reserve, half of both their bonds; past that, the escrow is short.
- **A conviction of the state undoes payments.** It drops the lying batch and every later one, so payments in them are undone and every account leaves with its balance before them. An exit from them already paid stays paid, which took a second operator's vouch, and the reserve covers it as far as it goes. Once the hatch is open, a lie about the state can no longer be convicted.
- **A guardian can stall an account.** It cannot spend, but a hostile guardian can keep the account frozen and cancel every change its owner makes. Keys cannot be replaced, and delegate keys are not built.
- **Privacy has limits.** The sequencer, the watchers and the readers see every transaction. The public sees who deposited how much, and a claimed payout's destination and amount; with few users, timing can link them. A batch nobody vouched for can be forced open. Sealing uses ML-KEM-1024 alone, because the registry publishes no X25519 key.
- **A promise is only as good as its signer's bond.** A replaced operator may withdraw its bond a day after it was replaced, so a broken promise must be claimed by then. A kept promise could be paid wrongly only if every operator stayed offline for the whole answer window.
- **Watchers can stall payouts.** A compromised watcher can freeze them for 6 hours at a time, but cannot move funds.
- **Batches hold nine signed transfers.** The public RPC refuses requests over 128 KiB, and each user transaction carries its 4,627-byte ML-DSA-87 signature (row 92). Gas would allow 32 (`contracts/test/Gas.t.sol`), and a batch of inbox entries, which carry no signature, can hold 32.
- **Slashed QOR belongs to nobody.** Half of each slashed bond goes into a reserve that pays for repairs, or into the escrow when a conviction closes the rollup. What the repairs do not use stays in the contract after every balance has left, owned by no account (rows 68, 82).
- **Gas is charged on the limit.** The chain charges at least half of a transaction's gas limit (EVIDENCE row 32).
- **The services use one public RPC,** which refused every request from all three of them twice on 20 Nov (row 29).
- **Deposits need an EVM wallet.** QoreX signs the rollup's messages, but a deposit is an EVM transaction from the account itself, inside an EVM window.
- **Not audited.**

## Credits

QoreChain's `@qorechain/sdk`, `@qorechain/qoreseal`, `@qorechain/qoresign` and `@qorechain/evm`; `@noble/post-quantum` and `@noble/hashes`; viem; uqr; Foundry and forge-std. MIT licence.
