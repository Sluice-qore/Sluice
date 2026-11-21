# Exit Governor

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react, and whose accounts a stolen key cannot empty.

Bridges and rollups have lost far more money through unchecked exits than through broken signatures. Exit Governor puts limits on the way out, at every level, and keeps the way out open:

- **Batches.** The contract accepts a batch only with the sequencer's ML-DSA-87 signature and books that balance: the QOR in accounts plus the QOR sent out must equal the QOR deposited. Anyone can prove a wrong batch during its window. A watcher that replayed a batch can vouch for it, which makes it final in an hour; a batch nobody vouched for waits a day.
- **The bridge.** Money leaves through a budget sized to the escrow (2% at once, refilling at 20% an hour), first come, first served. A watcher's ML-DSA-87-signed alarm freezes payouts. One watcher can freeze; lifting the freeze or dropping a claim takes all of them.
- **Each account.** An account can set a spending cap per hour and a guardian, another account or a second device, that can freeze it but never spend from it. Tightening is immediate; loosening waits a day, and the guardian can cancel it. A stolen key takes at most one hour's cap before the guardian freezes it.
- **Privacy.** Batch data and each deposit's recipient are sealed with ML-KEM-1024 to the operators, using the keys they published in QoreChain's KEM registry. A payout shows where QOR goes, never who sent it. Account leaves are blinded, so a proof leaks no neighbour's balance. The services show an account's data only to the account itself, after it signs in with its ML-DSA-87 key.
- **Payments.** A payment carries a signed reference, so a request link or QR code can be paid and the payment proven to anyone, checked in a browser. The sequencer promises to include each payment within two minutes, and its bond pays the payee if it does not.
- **The way out.** Any signed transaction the sequencer ignores can be forced on chain, a guardian's freeze included. If the sequencer stops, anyone can open the escape hatch, and every account leaves with its last final balance.

There is no admin key. Built for [Build Before Q-Day](https://build.qorechain.io), Protocol Builders track. Testnet only.

## Live on QoreChain testnet

| Deployment | `ExitGovernor` | `Adjudicator` |
|---|---|---|
| Version 3, main: an hour for a vouched-for batch, a day otherwise | `0xd9535b1bfef4988fadc68475f236bf14b144eebd` | `0xc5681f31a2aa364a18bc07df59010928bd46baa8` |
| Version 3, drill: every clock in minutes | `0x1a6eb0285cce917be35843714138358acf64579a` | `0x278382035ac1d0e677f0264d7b6b90a5edeaba5d` |
| Version 2, main | `0x0a58b30e71704d427ed06e7a6b9da112299dcad7` | `0x20f2b6be153fdcfc28eac631483e8a98759b06ee` |
| Version 2, drill (closed through its hatch) | `0x2a668c9d703654327ab9b20e99c16188c989d06b` | `0x33decd319c48ee8546c730439e0c4bb5687179f8` |
| Version 1 (tag `v1`), winding down | `0x88be752256e55141d13d07b046f26b15b7febdf6` | `0x799af5a2cf32797e5a4da69f65919f95cc11ebba` |

What has run on version 3, with hashes in [EVIDENCE.md](EVIDENCE.md) (rows 56 to 64):

- **Private deposits:** one for the depositor and one for another account; the chain holds only commitments.
- **A guarded account:** a cap of 0.3 QOR an hour and a guardian. A payment over the cap refused, a guardian's freeze, a frozen account's payment refused, and the guardian's freeze forced on chain past the sequencer.
- **A proof of payment** for "invoice 7", which passes every check from the CLI and in the browser, and fails when the reference or the amount is changed.
- **Promises:** one kept, whose false claim a watchtower answered in 7 s, and one broken, paid from the bond.
- **Drill "cap":** the real sequencer key signs a payment past an account's cap. Proven wrong 6 blocks (9 s) after it landed; the Adjudicator re-ran the cap on chain.
- **A deposit nobody can open,** refunded to its depositor.

Versions 1 and 2 ran the rest: the minting, redirecting and unbalanced drills, attestations and the slow path, the no-forced-reveal rule, sign-in, forced exits, and the escape hatch emptying a rollup (rows 1 to 55).

## The six requirements

| Requirement | How | Check |
|---|---|---|
| ML-DSA-signed batches | Every batch must carry the sequencer's ML-DSA-87 signature over a text naming the chain, the contract and every header field, the batch's time included. The contract checks it with `pqcVerify` against the key it bound from the chain's registry | EVIDENCE rows 56 and 57; `test_submit_*` |
| Withdrawal | An exit names any destination; once its batch is final, the watchtowers claim and pay it through the budget. Any transaction can be forced past the sequencer, and the escape hatch pays every balance if the sequencer stops. A stolen key's withdrawals are held to the account's cap | EVIDENCE rows 35 to 37, 49, 50, 58, 64; `test_payout_*`, `test_forcedExit_*`, `test_hatch_*`, `test_cap_*` |
| Verified settlement receipt | A payout receipt, an account receipt, or a proof of payment: the batch header, the sequencer's signature, finality, a proof, and for a payment the payer's own signature. All checkable without trusting our servers, in the browser or with `exitgov verify` | EVIDENCE rows 48 and 59; `evidence/2026-11-21-drill-v3-proof-of-payment.json` |
| Watchtower | Opens each sealed batch with its own ML-KEM key, replays it, vouches for it or sends the matching fraud proof, relays forced transactions, answers false promise claims, and claims and pays final payouts | EVIDENCE rows 38 to 45, 60, 62 |
| ML-KEM data protection | Batch data and each deposit's recipient are sealed with QoreSeal (ML-KEM-1024) to the operators' registry keys. Only hashes, commitments and sealed bytes go on chain; a vouched-for batch cannot be forced open | EVIDENCE rows 43, 44, 57, 63 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) | |

## Check it yourself

Needs Node 22+, pnpm and Foundry.

```bash
git clone --recurse-submodules <this repo> && cd exit-governor
pnpm install
pnpm test                                     # 94 contract tests + 16 library tests
LIVE=1 pnpm --filter @exitgov/core test       # a 17th test checks a signature against the live pqcVerify
cd packages/services
DEPLOYMENT=diana-v3-drill npx tsx src/cli.ts info
DEPLOYMENT=diana-v3-drill npx tsx src/cli.ts verify ../../evidence/2026-11-21-drill-v3-proof-of-payment.json
```

The same file can be dropped on the web page, which checks it in the browser.

The contract and the TypeScript library implement the same [specification](SPEC.md). `vectors/core-v3.json` is written by the library with real ML-DSA-87 keys and checked by `contracts/test/Vectors.t.sol`: the contract rebuilds every text and hash, replays the same policy arithmetic, accepts the library's batch, and upholds the library's fraud proofs.

## Build on it

The governor is a library. Any contract that holds value for others can inherit it: payouts in order through a budget, post-quantum keys bound from the chain's registry, and watchers who can freeze. [docs/GOVERNOR.md](docs/GOVERNOR.md) walks through an example vault, and shows how to add your own rule to the rollup, with its fraud proof; the spending cap is the worked example.

## The web page

```bash
pnpm --filter @exitgov/web dev                # http://localhost:5173, or ?deployment=diana-v3-drill
```

It reads the contract straight from the public EVM RPC, so the board and the event history need nothing of ours:

- **Right now:** escrow, the books, what can leave at this moment, payouts frozen or open, which batches a watcher vouched for and when the newest is final, the inbox, the bond behind the promises, and whether each watchtower agrees with the chain's state.
- **What happened:** every event the contract and its promise court have emitted, the drills among them.
- **Check a receipt:** a payout, a file, or a proof of payment from a transaction hash and its reference, checked in the browser. "Change one digit" shows a check failing.
- **Use it with QoreX:** connect and sign in once, then make a private deposit for yourself or anyone, request a payment with a link and a QR code, pay one with a reference and see the sequencer's promise checked, exit to any address, set a cap and a guardian, act as a guardian for someone else, force an exit, and download a proof of payment.

Transactions go to the sequencer, and proofs and payouts come from a watchtower, at `localhost:8787` to `8789` by default (`8797` to `8799` for the drill deployment). Point a hosted copy elsewhere with `?sequencer=<url>&watchtowers=<url>,<url>`.

## How it works

```
users ──sign (ML-DSA-87)──► sequencer ──signed batch + ML-KEM-sealed data──► ExitGovernor (QoreChain EVM)
  │   ◄──signed promise──┘                                                     │   ▲   └─ PromiseCourt
  └──signed forced tx──► watchtower ◄──────── events, calldata ────────────────┘   │
                         opens, replays ── attestation, fraud proof, claims ───────┤
                                        └─ signed alarm (freeze) ──────────────────┘
```

1. A user deposits QOR into `ExitGovernor` with a commitment to the recipient, sealed to the operators. It joins the inbox.
2. Users sign payments, exits and policy changes, in QoreX (`signArbitrary`, from the web page) or with the CLI, and send them to the sequencer, which answers a payment with a signed promise.
3. The sequencer takes the inbox first, opens the deposits, applies the transactions and each account's rules to a sparse Merkle tree of blinded accounts, seals the batch, signs the header and submits it. The contract checks the signature, the books and the clock.
4. Each watchtower opens the batch and replays it. If it is right, a watchtower vouches for it, and it is final after an hour; nobody vouching means a day. If it is wrong, the watchtower proves one transition wrong: the `Adjudicator` re-runs it, the user's ML-DSA-87 signature and the account's cap included. A wrong batch and every later one are dropped, and the bond is slashed.
5. Once a batch is final, its exits are claimed and paid in queue order from the budget, unless a watcher has frozen payouts.
6. If the sequencer ignores a transaction, the user or a guardian signs it and a watchtower queues it on chain. If it breaks a promise, the payee claims it and the bond pays. If it stops, the escape hatch opens once an inbox entry has waited two hours.

## Run it

```bash
cd packages/services
npx tsx src/cli.ts keys new sequencer watcher-1 watcher-2 auditor alice bob
# fund the sequencer from https://dashboard.qorechain.io/faucet, then:
npx tsx src/cli.ts setup sequencer --kem               # the sequencer, watchers and auditor publish ML-KEM keys
npx tsx src/cli.ts fund sequencer watcher-1 2          # and the others
npx tsx src/cli.ts setup watcher-1 --kem
npx tsx src/cli.ts window sequencer 20 && npx tsx src/cli.ts deploy     # or DEPLOYMENT=diana-v3-drill ... deploy --drill
npx tsx src/cli.ts sequencer &                          # :8787
npx tsx src/cli.ts watchtower watcher-1 &               # :8788
npx tsx src/cli.ts watchtower watcher-2 8789 &          # :8789
pnpm --filter @exitgov/web dev &                        # :5173
npx tsx src/cli.ts window alice 4 && npx tsx src/cli.ts deposit alice 2 && npx tsx src/cli.ts deposit alice 1 for bob
npx tsx src/cli.ts policy alice 0.5 bob                 # a cap per hour and a guardian
npx tsx src/cli.ts transfer alice bob 0.25 --ref "invoice 7"    # prints the sequencer's promise
npx tsx src/cli.ts freeze bob alice && npx tsx src/cli.ts unfreeze bob alice
npx tsx src/cli.ts exit bob 0x… 0.5 && npx tsx src/cli.ts force exit bob bob 0.25
npx tsx src/cli.ts payment-receipt <tx hash> "invoice 7" proof.json && npx tsx src/cli.ts verify proof.json
npx tsx src/cli.ts drill cap alice bob 0.4             # also: mint, redirect, books (stop the sequencer first)
```

## Limits

- **Testnet only.** `pqcVerify` and `pqcKeyStatus` are inactive on QoreChain mainnet, where the contract would refuse every batch.
- **Not every layer is post-quantum.** EVM transactions are signed with secp256k1 inside an EVM window; the post-quantum guarantee comes from the ML-DSA-87 checks inside the contract. QoreChain's validators sign blocks with ed25519.
- **The sequencer is a single operator.** It cannot steal or censor, but if it stops, the rollup closes through the escape hatch rather than carrying on.
- **A guardian can stall an account.** It cannot spend, but a hostile guardian can keep the account frozen and cancel every change its owner makes. Keys cannot be replaced, and delegate keys are not built.
- **Privacy has limits.** The sequencer, the watchers and the auditor see every transaction. The public sees who deposited how much, and a claimed payout's destination and amount; with few users, timing can link them. A batch nobody vouched for can be forced open. Sealing uses ML-KEM-1024 alone, because the registry publishes no X25519 key.
- **A promise is only as good as the bond.** A kept promise could be paid wrongly only if every operator stayed offline for the whole answer window.
- **Watchers can stall payouts.** A compromised watcher can freeze them for 6 hours at a time, but cannot move funds.
- **Batches hold at most 16 transactions.** The public RPC caps simulation at 5,000,000 gas, and each user transaction carries a 4,627-byte signature (`contracts/test/Gas.t.sol`).
- **Gas is charged on the limit.** The chain charges at least half of a transaction's gas limit (EVIDENCE row 32).
- **The services use one public RPC,** which refused every request from all three of them twice on 20 Nov (row 29).
- **Deposits need an EVM wallet.** QoreX signs the rollup's messages, but a deposit is an EVM transaction from the account itself, inside an EVM window.
- **Not audited.**

## Credits

QoreChain's `@qorechain/sdk`, `@qorechain/qoreseal`, `@qorechain/qoresign` and `@qorechain/evm`; `@noble/post-quantum` and `@noble/hashes`; viem; uqr; Foundry and forge-std. MIT licence.
