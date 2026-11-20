# Exit Governor

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react.

Bridges and rollups have lost far more money through unchecked exits than through broken signatures. Exit Governor puts limits on the way out, and keeps the way out open:

- **Batches.** The contract accepts a batch only with the sequencer's ML-DSA-87 signature and books that balance: the QOR in accounts plus the QOR sent out must equal the QOR deposited. Anyone can prove a wrong batch during its window. A watcher that replayed a batch can vouch for it, which makes it final in an hour; a batch nobody vouched for waits a day.
- **Exits.** Money leaves through a budget sized to the escrow (2% at once, refilling at 20% an hour), first come, first served. A watcher's ML-DSA-87-signed alarm freezes payouts. One watcher can freeze; lifting the freeze or dropping a claim takes all of them.
- **The way out.** An exit the sequencer ignores can be forced on chain, and the next batches must take it. If the sequencer stops, anyone can open the escape hatch, and every account leaves with its last final balance.
- **Privacy.** Batch data is sealed with ML-KEM-1024 to the watchers and an auditor, using the keys they published in QoreChain's KEM registry. A payout shows where QOR goes, never who sent it. The services show an account's balance only to the account itself, after it signs in with its ML-DSA-87 key.

There is no admin key. Built for [Build Before Q-Day](https://build.qorechain.io), Protocol Builders track. Testnet only.

## Live on QoreChain testnet

| | `ExitGovernor` | `Adjudicator` (stateless fraud checks) |
|---|---|---|
| Version 2, main: an hour to challenge a vouched-for batch, a day otherwise | `0x0a58b30e71704d427ed06e7a6b9da112299dcad7` | `0x20f2b6be153fdcfc28eac631483e8a98759b06ee` |
| Version 2, drill: the same contract with every clock in minutes | `0x2a668c9d703654327ab9b20e99c16188c989d06b` | `0x33decd319c48ee8546c730439e0c4bb5687179f8` |
| Version 1 (tag `v1`) | `0x88be752256e55141d13d07b046f26b15b7febdf6` | `0x799af5a2cf32797e5a4da69f65919f95cc11ebba` |

What has run on version 2, with hashes in [EVIDENCE.md](EVIDENCE.md) (rows 32 to 50 on the drill deployment, 51 to 53 on main):

- Deposits, transfers, an exit to another address and a **forced exit** past the sequencer, each signed by the user's registered ML-DSA-87 key. Watchers vouched for each batch; payouts were claimed within 30 s of finality and paid through the budget.
- **Three drills with the real sequencer key**, each a batch that lies:
  - "mint" credits the sequencer 3 QOR inside the accounts root, with totals that balance. With every watcher off, it waited past the short window unfinalized, because nobody vouched for it. A watchtower came back and proved it wrong; the bond was slashed.
  - "redirect" sends alice's exit to the sequencer. Proven wrong **6 blocks (8 s)** after it landed.
  - "books" raises the supply to match the mint. The contract refuses it on submission.
- **No forced reveal of a vouched-for batch.** One watcher's "data unavailable" alarm froze payouts but demanded nothing; the same alarm about a batch nobody vouched for demanded the data, and the sequencer revealed it 4 blocks later.
- **Sign-in.** Each service shows an account only to that account; reading another's, or signing in with the wrong key, is refused.
- **The escape hatch.** With the sequencer stopped, the keepers opened the hatch 10 minutes after a deposit no batch took, queued every balance to its owner, and refunded the deposit.

Version 1 ran the first drill, the freeze, and the web page end to end, with stand-ins for QoreX and the EVM wallet in a headless browser (rows 1 to 31).

## The six requirements

| Requirement | How | Check |
|---|---|---|
| ML-DSA-signed batches | Every batch must carry the sequencer's ML-DSA-87 signature over a text naming the chain, the contract and every header field. The contract checks it with `pqcVerify` against the key it bound from the chain's registry. An answer from an inactive precompile is never taken as a verdict | EVIDENCE rows 33 to 35; `test_submit_*` |
| Withdrawal | An exit names any destination. Once its batch is final, anyone claims the payout with the transition's proof, and `processQueue` pays it from the budget; the watchtowers do both. A forced exit goes past the sequencer, and the escape hatch pays every balance if the sequencer stops | EVIDENCE rows 35 to 37, 49, 50; `test_payout_*`, `test_forcedExit_*`, `test_hatch_*` |
| Verified settlement receipt | A payout receipt (an exit is settled) or an account receipt (a balance is settled): the batch header, the sequencer's signature, finality and a proof, all checkable without trusting our servers. The page checks one in the browser, ML-DSA-87 signature included; `exitgov verify` does the same from a file | EVIDENCE row 48; `evidence/2026-11-20-drill-payout-receipt.json` |
| Watchtower | Opens each sealed batch with its own ML-KEM key, replays it, vouches for it or sends the matching fraud proof, relays forced exits, and claims and pays final payouts. If it cannot read a batch, its signed alarm makes the sequencer reveal the data or lose its bond | EVIDENCE rows 38 to 45 |
| ML-KEM data protection | Batch data is sealed with QoreSeal (ML-KEM-1024) to the watchers' and the auditor's registry keys. Only hashes and the sealed bytes go on chain, and a vouched-for batch cannot be forced open | EVIDENCE rows 43 and 44 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) | |

## Check it yourself

Needs Node 22+, pnpm and Foundry.

```bash
git clone --recurse-submodules <this repo> && cd exit-governor
pnpm install
pnpm test                                     # 69 contract tests + 10 library tests
LIVE=1 pnpm --filter @exitgov/core test       # an 11th test checks a signature against the live pqcVerify
cd packages/services && npx tsx src/cli.ts info    # reads the deployed contract; needs .keys/ for the key check
DEPLOYMENT=diana-drill npx tsx src/cli.ts verify ../../evidence/2026-11-20-drill-payout-receipt.json
```

The same receipt file can be dropped on the web page, which checks it in the browser.

The contract and the TypeScript library implement the same [specification](SPEC.md). `vectors/core-v2.json` is written by the library with real ML-DSA-87 keys and checked by `contracts/test/Vectors.t.sol`: the contract accepts the library's batch and convicts the library's fraud proof.

## Build on it

The governor is a library. Any contract that holds value for others can inherit it: payouts in order through a budget, post-quantum keys bound from the chain's registry, and watchers who can freeze. [docs/GOVERNOR.md](docs/GOVERNOR.md) walks through an example vault, and shows how to add your own rule to the rollup, with its fraud proof.

## The web page

```bash
pnpm --filter @exitgov/web dev                # http://localhost:5173, or ?deployment=diana-drill
```

It reads the contract straight from the public EVM RPC, so the board and the event history need nothing of ours:

- **Right now:** escrow, the books, what can leave at this moment, whether payouts are frozen or the hatch is open, which batches a watcher vouched for and when the newest is final, the inbox, and whether each watchtower agrees with the chain's state.
- **What happened:** every event the contract has emitted, the drills among them.
- **Check a payout receipt:** rebuilds the signed batch text, checks the sequencer's ML-DSA-87 signature in the browser, asks the chain for the bound key and finality, and checks the transition against the batch. "Change one digit" shows the check failing.
- **Use it with QoreX:** connect QoreX and sign in once, see your balance and your exits, deposit through an EVM wallet that holds the same account, sign transfers and exits to any address in QoreX, force an exit past the sequencer, and check your settled balance.

Transactions go to the sequencer, and proofs and payouts come from a watchtower, at `localhost:8787` to `8789` by default (`8797` to `8799` for the drill deployment). Point a hosted copy elsewhere with `?sequencer=<url>&watchtowers=<url>,<url>`.

## How it works

```
users ──sign (ML-DSA-87)──► sequencer ──signed batch + ML-KEM-sealed data──► ExitGovernor (QoreChain EVM)
  │                                                                            │   ▲
  └──signed forced exit──► watchtower ◄──────── events, calldata ──────────────┘   │
                           opens, replays ── attestation, fraud proof, claims ─────┤
                                          └─ signed alarm (freeze) ────────────────┘
```

1. A user deposits QOR into `ExitGovernor`. The deposit binds their registered ML-DSA-87 key and joins the inbox.
2. Users sign transfers and exits, in QoreX (`signArbitrary`, from the web page) or with the CLI, and send them to the sequencer.
3. The sequencer takes the inbox first, applies the transactions to a sparse Merkle tree of accounts, seals the batch, signs the header and submits it. The contract checks the signature and the books.
4. Each watchtower opens the batch and replays it. If it is right, a watchtower vouches for it, and it is final after an hour; nobody vouching means a day. If it is wrong, the watchtower proves one transition wrong: the `Adjudicator` re-runs it, including the user's ML-DSA-87 signature through `pqcVerify`. A wrong batch and every later one are dropped, and the sequencer's bond is slashed.
5. Once a batch is final, its exits are claimed and paid in queue order from the budget, unless a watcher has frozen payouts.
6. If the sequencer ignores an exit, the user signs it and a watchtower queues it on chain. If the sequencer stops, the escape hatch opens once an inbox entry has waited two hours.

## Run it

```bash
cd packages/services
npx tsx src/cli.ts keys new sequencer watcher-1 watcher-2 auditor alice bob
# fund the sequencer from https://dashboard.qorechain.io/faucet, then:
npx tsx src/cli.ts setup sequencer
npx tsx src/cli.ts fund sequencer watcher-1 2          # and the others
npx tsx src/cli.ts setup watcher-1 --kem                # watchers and the auditor publish ML-KEM keys
npx tsx src/cli.ts window sequencer 20 && npx tsx src/cli.ts deploy     # or: deploy --drill, with DEPLOYMENT=diana-drill
npx tsx src/cli.ts sequencer &                          # :8787
npx tsx src/cli.ts watchtower watcher-1 &               # :8788
npx tsx src/cli.ts watchtower watcher-2 8789 &          # :8789
pnpm --filter @exitgov/web dev &                        # :5173
npx tsx src/cli.ts window alice 4 && npx tsx src/cli.ts deposit alice 2
npx tsx src/cli.ts transfer alice bob 0.5 && npx tsx src/cli.ts exit alice 0x… 0.5
npx tsx src/cli.ts force bob bob 0.25                   # past the sequencer, through a watchtower
npx tsx src/cli.ts drill mint alice bob 0.1             # also: redirect, books (stop the sequencer first)
```

## Limits

- **Testnet only.** `pqcVerify` and `pqcKeyStatus` are inactive on QoreChain mainnet, where the contract would refuse every batch.
- **Not every layer is post-quantum.** EVM transactions are signed with secp256k1 inside an EVM window; the post-quantum guarantee comes from the ML-DSA-87 checks inside the contract. QoreChain's validators sign blocks with ed25519.
- **The sequencer is a single operator.** It cannot steal or censor, but if it stops, the rollup closes through the escape hatch rather than carrying on.
- **Bound keys cannot rotate.** A key is bound once.
- **Privacy has limits.** The sequencer, the watchers and the auditor see every transaction. A claimed payout shows its destination and amount, which timing can link to a sender in a small batch. A batch nobody vouched for can be forced open. Sealing uses ML-KEM-1024 alone, because the registry publishes no X25519 key.
- **Watchers can stall payouts.** A compromised watcher can freeze them for 6 hours at a time, but cannot move funds.
- **Batches hold at most 16 transactions.** The public RPC caps simulation at 5,000,000 gas, and each user transaction carries a 4,627-byte signature (`contracts/test/Gas.t.sol`).
- **Gas is charged on the limit.** The chain charges at least half of a transaction's gas limit (EVIDENCE row 32), so every limit we set is close to the real cost.
- **The services use one public RPC,** which refused every request from all three of them twice on 20 Nov (row 29). A watcher meant to be relied on should read from its own node.
- **Deposits need an EVM wallet.** QoreX signs the rollup's messages, but a deposit is an EVM transaction from the account itself, inside an EVM window.
- **Not audited.**

## Credits

QoreChain's `@qorechain/sdk`, `@qorechain/qoreseal` and `@qorechain/qoresign`; `@noble/post-quantum` and `@noble/hashes`; viem; Foundry and forge-std. MIT licence.
