# Exit Governor

A payments rollup on QoreChain whose bridge cannot be drained faster than its watchers can react.

Bridges and rollups have lost far more money through unchecked exits than through broken signatures. Exit Governor puts two limits on the way out:

- **Batches.** The contract accepts a batch only with the sequencer's ML-DSA-87 signature, and anyone can prove a wrong batch during the challenge window.
- **Exits.** Money leaves through a budget sized to the escrow (2% at once, refilling at 20% an hour), first come, first served. A watcher's ML-DSA-87-signed alarm freezes payouts. One watcher can freeze; lifting the freeze or dropping a claim takes all of them.

Batch data is sealed with ML-KEM-1024 to the watchers and an auditor, using the keys they published in QoreChain's KEM registry. There is no admin key.

Built for [Build Before Q-Day](https://build.qorechain.io), Protocol Builders track. Testnet only.

## Live on QoreChain testnet

| | Address |
|---|---|
| `ExitGovernor` | `0x88be752256e55141d13d07b046f26b15b7febdf6` |
| `Adjudicator` (stateless fraud checks) | `0x799af5a2cf32797e5a4da69f65919f95cc11ebba` |

What has run, with hashes in [EVIDENCE.md](EVIDENCE.md):

- Deposits, a transfer and two exits, each signed by the user's registered ML-DSA-87 key.
- A **drill**: the real sequencer key signed a batch that minted 3 QOR out of nothing.
  - Our watchtower proved it wrong **5 blocks (7 s)** after it landed, and the contract rejected it.
  - The proof made the contract re-check the user's ML-DSA-87 signature with the `pqcVerify` precompile and re-run the transfer.
  - The 5 QOR bond was slashed: half to the watchtower, half into the escrow.
- A **freeze**: one signed alarm stopped payouts. A payout attempt reverted. Both watchers' signatures lifted it.

## The six requirements

| Requirement | How | Check |
|---|---|---|
| ML-DSA-signed batches | Every batch must carry the sequencer's ML-DSA-87 signature over a text naming the chain, the contract and every header field. The contract checks it with `pqcVerify` against the key it snapshotted from the chain's registry, and refuses the batch otherwise. An answer from an inactive precompile is never taken as a verdict | EVIDENCE rows 14 to 16; `test_submit_*` |
| Withdrawal | Exit transactions move a balance into an exit total. Once the batch is final, anyone queues the claim with a state proof, and `processQueue` pays it from the budget | `exitgov claim`, `exitgov process`; `test_exit_*`, `test_queue_*` |
| Verified settlement receipt | Batch header, sequencer signature, finality and the account's state proof, all checkable without trusting our servers. The watchtower serves proofs independently of the sequencer | `exitgov claim` uses the watchtower's proof |
| Watchtower | Opens each sealed batch with its own ML-KEM key, replays it, and sends the matching fraud proof. If it cannot read a batch, it raises a signed alarm that forces the sequencer to reveal the data or lose its bond | EVIDENCE rows 14 to 17 |
| ML-KEM data protection | Batch data is sealed with QoreSeal (ML-KEM-1024) to the watchers' and auditor's registry keys. Only hashes and the sealed bytes go on chain | EVIDENCE rows 6 to 8, 14 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) | |

## Check it yourself

Needs Node 22+, pnpm and Foundry.

```bash
git clone --recurse-submodules <this repo> && cd exit-governor
pnpm install
pnpm test                                     # 48 contract tests + 8 library tests
LIVE=1 pnpm --filter @exitgov/core test       # a 9th test checks a signature against the live pqcVerify
cd packages/services && npx tsx src/cli.ts info    # reads the deployed contract; needs .keys/ for the key check
```

The contract and the TypeScript library implement the same [specification](SPEC.md). `vectors/core-v1.json` is written by the library and rebuilt byte for byte by `contracts/test/Vectors.t.sol`.

## How it works

```
users ──sign (ML-DSA-87)──► sequencer ──signed batch + ML-KEM-sealed data──► ExitGovernor (QoreChain EVM)
                                                                               │   ▲
                                         watchtower ◄──── events, calldata ────┘   │
                                          opens, replays, proves ──fraud proof──────┤
                                                              └──signed alarm (freeze)
```

1. A user deposits QOR into `ExitGovernor`. The deposit binds their registered ML-DSA-87 key, and only a key with a proven possession is accepted.
2. Users sign transfers and exits, in QoreX (`signArbitrary`) or with the CLI, and send them to the sequencer.
3. The sequencer applies them to a sparse Merkle state tree, seals the batch, signs the header and submits it.
4. For one hour anyone can prove a transition wrong. The `Adjudicator` re-runs it, including the user's ML-DSA-87 signature through `pqcVerify`. A wrong batch is dropped, and the sequencer's bond is slashed.
5. Once a batch is final, exits are claimed and paid in queue order from the budget, unless a watcher has frozen payouts.

## Run it

```bash
cd packages/services
npx tsx src/cli.ts keys new sequencer watcher-1 watcher-2 auditor alice bob
# fund the sequencer from https://dashboard.qorechain.io/faucet, then:
npx tsx src/cli.ts setup sequencer
npx tsx src/cli.ts fund sequencer watcher-1 2          # and the others
npx tsx src/cli.ts setup watcher-1 --kem                # watchers and the auditor publish ML-KEM keys
npx tsx src/cli.ts window sequencer 20 && npx tsx src/cli.ts deploy
npx tsx src/cli.ts sequencer &                          # :8787
npx tsx src/cli.ts watchtower watcher-1 &               # :8788
npx tsx src/cli.ts window alice 8 && npx tsx src/cli.ts deposit alice 5
npx tsx src/cli.ts transfer alice bob 1 && npx tsx src/cli.ts exit alice 2
npx tsx src/cli.ts drill alice bob 0.5                  # the staged attack
```

## Limits

- **Testnet only.** `pqcVerify` and `pqcKeyStatus` are inactive on QoreChain mainnet, where the contract would refuse every batch.
- **Not every layer is post-quantum.**
  - EVM transactions themselves are signed with secp256k1 inside an EVM window. The post-quantum guarantee comes from the ML-DSA-87 checks inside the contract, not from the transaction signature.
  - QoreChain's validators sign blocks with ed25519.
- **The sequencer is a single operator.** If it stops, balances that have not been exited stay in the rollup. An escape hatch is the next piece of work.
- **Bound keys cannot rotate.** A key is bound once.
- **Confidentiality is limited.** A demanded reveal makes that batch public. Sealing uses ML-KEM-1024 alone, because the registry publishes no X25519 key.
- **Watchers can stall payouts.** A compromised watcher can freeze them for 6 hours at a time, but cannot move funds.
- **Batches hold at most 16 transactions.** The public RPC caps simulation at 5,000,000 gas, and each user transaction carries a 4,627-byte signature (`contracts/test/Gas.t.sol`).
- **Not audited.**

## Credits

QoreChain's `@qorechain/sdk`, `@qorechain/qoreseal` and `@qorechain/qoresign`; `@noble/post-quantum` and `@noble/hashes`; viem; Foundry and forge-std. MIT licence.
