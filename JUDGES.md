# For judges

Exit Governor is a payments rollup on QoreChain testnet, settled by its own contracts on the EVM lane. It is built so that a bridge cannot be drained faster than its watchers can react, the public cannot read who paid whom, a stolen key cannot empty an account, and users can always leave. Every batch, vouch, alarm, promise, takeover and reader's demand is signed with ML-DSA-87 and checked on chain through `pqcVerify`; batch data and deposit recipients are sealed with ML-KEM-1024. Every operator stakes a bond that grows with the escrow, and loses it for a batch it signed or vouched for that is proven wrong, even after the batch is final. A batch pays nothing until a second bonded operator vouches for it, and one proven wrong after it is final is repaired: a lying payout is replaced by the right one, and a lie about the state closes the rollup at the batch before it.

## Check it in one command

Needs Node 22+, pnpm and [Foundry](https://getfoundry.sh). No keys, no accounts.

```bash
git clone --recurse-submodules <this repo> && cd exit-governor
pnpm install
pnpm judge
```

It runs the 138 contract tests and the 17 library tests, then reads the live chain through the public RPC. Among the tests: invariant tests that drive the budget with random deposits, payouts and time (`contracts/test/invariant/Budget.t.sol`), and a differential test in which the on-chain `Adjudicator` must reach the TypeScript state machine's verdict on every transition of random batches and on random lies in them, a few hundred calls per run (`contracts/test/Differential.t.sol`, cases from `packages/core/scripts/write-fuzz.ts`). The checks on the live chain:

- the version 6 and version 5 deployments: the contract code, the promise court, the operators contract and, from version 6, a hatch that names its governor, every operator's and reader's bound ML-DSA-87 key, a bonded active sequencer or an open hatch, books that balance against the deposits the batches took, and every batch signed by an operator;
- the version 6 drill deployment's history: a final payout lie convicted and the right payout queued in its place, and a final state lie that closed the rollup at the batch before it;
- the version 5 drill deployment's history: a silent sequencer replaced and fined, an unbonded one replaced, a wrong batch proven wrong, a final one convicted, a reader's demand, the hatch opened with its rewards paid, a bond withdrawn;
- the receipts in `evidence/` for versions 5 and 6, re-checked: the batch signature, the signing operator's bound key, finality, inclusion, and for a payment the payer's signature;
- every transaction [EVIDENCE.md](EVIDENCE.md) cites, EVM and native: that it exists and did what its row says.

It ends in `PASS` or `FAIL`, in about half a minute after the tests. `pnpm judge --no-tests` skips the tests.

## The six requirements

| Requirement | Where to look |
|---|---|
| ML-DSA-signed batches | `ExitGovernor.submitBatch` and `Adjudicator.batchSigned`; SPEC section 9; EVIDENCE rows 56, 57, 71, 85 |
| Withdrawal | Exits paid through a budget (SPEC section 13), forced transactions (section 7), standby sequencers (section 17), the escape hatch with a saved receipt (section 15); EVIDENCE rows 35 to 37, 49, 50, 66 to 68, 71, 74, 82, 83, 94, 97, 98 |
| Verified settlement receipt | `verifyReceipt` in `packages/core/src/chain.ts`, the same code in the browser; `exitgov verify <file>`; EVIDENCE rows 48, 59, 73, 94 |
| Watchtower | `packages/services/src/watchtower.ts`; EVIDENCE rows 38 to 45, 60, 62, 71, 74, 85 to 90, 97, 98 |
| ML-KEM data protection | QoreSeal envelopes to the operators' and readers' registry keys (SPEC sections 7, 9, 12); EVIDENCE rows 43, 44, 57, 63, 86 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) |

## What to read, in order

1. [README.md](README.md): what it does, what has run, the limits.
2. [EVIDENCE.md](EVIDENCE.md): one row per claim, with its transaction. The drills are the interesting rows: lying batches signed with the real sequencer key and caught within seconds (rows 38 to 42, 62, 74, 85), a voucher slashed with the liar (row 85), final lies made while the watchtowers were away: one paid before its conviction in version 5 (rows 89, 90), and in version 6 one whose claim was refused and whose payee was paid by the contract, and one that closed the rollup (rows 97, 98); a sequencer stopped, replaced and fined (rows 71, 87); and the gaps we found live and fixed (rows 40, 70, 80, 88, 90, 92, 93, 99).
3. [SPEC.md](SPEC.md): the protocol both the contracts and the TypeScript library implement; `vectors/core-v5.json` keeps them in step.
4. [THREAT_MODEL.md](THREAT_MODEL.md): who is trusted for what, every attack we know of and what it achieves, and the loss bounds.
5. [docs/GOVERNOR.md](docs/GOVERNOR.md): the governor as a library for other contracts, and how to add a rule of your own, with its fraud proof.

## See it

```bash
pnpm --filter @exitgov/web dev     # http://localhost:5173; add ?deployment=diana-v6-drill for the drill deployment
```

The board, the event history and the receipt checks read the chain directly and work as soon as the page loads. Signing in, paying and the other actions need our services and a QoreX wallet; the services run on our machine and are not hosted yet.

## What we did not do

The [limits](README.md#limits) are listed in the README. The ones that matter most: it runs on testnet only, because `pqcVerify` is inactive on mainnet; the operators and readers are fixed sets run by the team; EVM transactions themselves are signed with secp256k1; and nothing is audited.
