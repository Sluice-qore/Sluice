# For judges

Exit Governor is a payments rollup on QoreChain testnet, settled by its own contracts on the EVM lane. It is built so that a bridge cannot be drained faster than its watchers can react, the public cannot read who paid whom, a stolen key cannot empty an account, and users can always leave. Every batch, attestation, alarm, promise and takeover is signed with ML-DSA-87 and checked on chain through `pqcVerify`; batch data and deposit recipients are sealed with ML-KEM-1024.

## Check it in one command

Needs Node 22+, pnpm and [Foundry](https://getfoundry.sh). No keys, no accounts.

```bash
git clone --recurse-submodules <this repo> && cd exit-governor
pnpm install
pnpm judge
```

It runs the 113 contract tests and the 16 library tests, then reads the live chain through the public RPC. Among the tests: invariant tests that drive the budget with random deposits, payouts and time (`contracts/test/invariant/Budget.t.sol`), and a differential test in which the on-chain `Adjudicator` must reach the TypeScript state machine's verdict on every transition of random batches and on random lies in them, a few hundred calls per run (`contracts/test/Differential.t.sol`, cases from `packages/core/scripts/write-fuzz.ts`). The checks on the live chain:

- both version 4 deployments: the contract code, the promise court, every operator's bound ML-DSA-87 key, a bonded active sequencer, books that balance against the deposits the batches took, and every batch signed by an operator;
- the drill deployment's history: a silent sequencer replaced, an unbonded one replaced, a wrong batch proven wrong, a bond withdrawn;
- the proof of payment in `evidence/`, re-checked: the batch signature, the signing operator's bound key, finality, the payer's signature, inclusion;
- every transaction [EVIDENCE.md](EVIDENCE.md) cites, EVM and native: that it exists and did what its row says.

It ends in `PASS` or `FAIL`, in about half a minute after the tests. `pnpm judge --no-tests` skips the tests.

## The six requirements

| Requirement | Where to look |
|---|---|
| ML-DSA-signed batches | `ExitGovernor.submitBatch` and `Adjudicator.batchSigned`; SPEC section 9; EVIDENCE rows 56, 57, 71 |
| Withdrawal | Exits paid through a budget (SPEC section 13), forced transactions (section 7), standby sequencers (section 17), the escape hatch (section 15); EVIDENCE rows 35 to 37, 49, 50, 66 to 68, 71, 74 |
| Verified settlement receipt | `verifyReceipt` in `packages/core/src/chain.ts`, the same code in the browser; `exitgov verify <file>`; EVIDENCE rows 48, 59, 73 |
| Watchtower | `packages/services/src/watchtower.ts`; EVIDENCE rows 38 to 45, 60, 62, 71, 74 |
| ML-KEM data protection | QoreSeal envelopes to the operators' registry keys (SPEC sections 7, 9, 12); EVIDENCE rows 43, 44, 57, 63 |
| Threat model | [THREAT_MODEL.md](THREAT_MODEL.md) |

## What to read, in order

1. [README.md](README.md): what it does, what has run, the limits.
2. [EVIDENCE.md](EVIDENCE.md): one row per claim, with its transaction. The drills are the interesting rows: lying batches signed with the real sequencer key and caught within seconds (rows 38 to 42, 62, 74), a sequencer stopped and replaced (row 71), and the bugs we found live and fixed (rows 40 and 70).
3. [SPEC.md](SPEC.md): the protocol both the contracts and the TypeScript library implement; `vectors/core-v4.json` keeps them in step.
4. [THREAT_MODEL.md](THREAT_MODEL.md): who is trusted for what, every attack we know of and what it achieves, and the loss bounds.
5. [docs/GOVERNOR.md](docs/GOVERNOR.md): the governor as a library for other contracts, and how to add a rule of your own, with its fraud proof.

## See it

```bash
pnpm --filter @exitgov/web dev     # http://localhost:5173; add ?deployment=diana-v4-drill for the drill deployment
```

The board, the event history and the receipt checks read the chain directly and work as soon as the page loads. Signing in, paying and the other actions need our services and a QoreX wallet; the services run on our machine and are not hosted yet.

## What we did not do

The [limits](README.md#limits) are listed in the README. The ones that matter most: it runs on testnet only, because `pqcVerify` is inactive on mainnet; the operators are a fixed set run by the team; EVM transactions themselves are signed with secp256k1; and nothing is audited.
