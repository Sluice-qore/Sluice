# Evidence

Every claim in this repository has a row here. All rows are on QoreChain testnet `qorechain-diana` (EVM chain id 9800).

To check a row yourself:

- **EVM rows** (`0x…` hashes): `cast receipt <hash> --rpc-url https://evm-testnet.qore.host`. The explorer cannot look up EVM hashes.
- **Native rows** (upper-case hashes): `https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/<hash>`.

Contracts:

- `ExitGovernor`: `0x88be752256e55141d13d07b046f26b15b7febdf6`
- `Adjudicator`: `0x799af5a2cf32797e5a4da69f65919f95cc11ebba`

## Read-only measurements

| # | What | Where |
|---|---|---|
| 1 | `pqcVerify` returns a 32-byte `false` for every malformed input tried and never reverts. A valid signature from `@noble/post-quantum` returns `true` | `evidence/2026-11-20-pqcverify-probe.txt` |
| 2 | The public EVM RPC caps `eth_call` and `eth_estimateGas` at 5,000,000 gas, whatever is requested | `evidence/2026-11-20-rpc-gas-cap.txt` |
| 3 | The testnet EVM accepts PUSH0, MCOPY and TSTORE (Cancun). An `eth_call` with BLOBBASEFEE returns an internal nil-pointer error | `eth_call` probes, 20 Nov 2026 |
| 4 | A batch signature made by `packages/core` verifies `true` on the live `pqcVerify`, and `false` with the mainnet chain id in the prefix | `LIVE=1 pnpm --filter @exitgov/core test` |

## Setup, 20 Nov 2026

| # | What | Transaction |
|---|---|---|
| 5 | Sequencer's ML-DSA-87 key registered with a proof of possession | `4E4753D3FBE284B61531DFD20C7F37DF230864DEDD1BD00DF30B8E2344158B9B` |
| 6 | watcher-1: ML-DSA-87 key with proof of possession, then ML-KEM-1024 key published | `D123887A9BC0F03D792103AC9F62D314DB65D3C3FB7BCE3C8696B6116CE58057`, `1D82C84F435AC13E989E641F4AFE7785614F2C2E4525EBE17B8BA46B6D6EF598` |
| 7 | watcher-2: the same | `17F19C079EFB2C81E297DA3E30B63080FED7DA7F326AA34BF93C12479094A8A1`, `8E5D43EEB239CD53103DBE8E6601CB9F6DA93B854D2A0635299EF808C640E331` |
| 8 | auditor: the same | `0FC38A9A109FE93A25C5E4FB2DEB6AB33620AC6297F80F998277C63C2D070749`, `926BBE4AE9EBC27EF000411F2B4877AF73EC95E591E0A8A4C4FA87D67B41B108` |
| 9 | alice and bob: ML-DSA-87 keys with proof of possession | `BB49C03A43A236786CFABC1F5BFE7CAFB9F86C0824B22762679EA603C66476B6`, `FC50AF04B22E0077EB297287D3B164FFB08D7426F9F830B9FD05ECB74E6A0136` |
| 10 | `Adjudicator` deployed, block 10,423,275 | `0x3ef18c2504b35cc117a35f81b7bb0a80acd4f0801461772063a16d0527d60a1a` |
| 11 | `ExitGovernor` deployed with a 5 QOR bond, block 10,423,277. Its constructor bound the sequencer's and both watchers' keys through the live `pqcKeyStatus`, which requires `possessionProven` | `0x1d5a2da4564040171b9f5ce5083b6cb2f0f89b00c0c4d19a39495bc1c0887cd7` |

## Live run, 20 Nov 2026

| # | What | Transaction |
|---|---|---|
| 12 | alice deposits 5 QOR; the call binds her key | `0xe9bc0ffde08d013b2529c8e601e130b4b2e6a835f1524a5ae23008db554cfe13` |
| 13 | bob deposits 2 QOR | `0x906dd2d4169749f3c977a37564008bd91377c6fff3170f269cefdf371baa4cc7` |
| 14 | Batch 0 (both deposits), block 10,423,547. The contract checked the sequencer's ML-DSA-87 signature with `pqcVerify`. watcher-1 opened the ML-KEM-sealed data with its registry key and verified the batch 5 s later | `0xdcc3ff97d769c1216b9f6e4608869e98d5f4ec0d6b437f92cdd7efc9f2b642b5` |
| 15 | Batch 1, block 10,423,620: alice pays bob 1 QOR, bob exits 1 QOR, alice exits 2 QOR. Each transaction is signed with the sender's registered ML-DSA-87 key. A transfer of 50 QOR from alice was refused before batching ("amount exceeds balance"). watcher-1 verified the batch 0.8 s later | `0xfb024a9979f7cb4ea2a1cb02c27b1ab4dd211c82dfa6cb2259c6faa236a5c98b` |
| 16 | **Drill.** Batch 2, block 10,423,636, signed with the real sequencer key: a genuine 0.5 QOR transfer from alice whose post root also credits the sequencer with 3 QOR it never deposited | `0xe49471fc521febad9f1538e6118b5f4b7f8e2626e5a6e5caa7f5df269fddb75c` |
| 17 | watcher-1's `challengeTransition`, block 10,423,641: **5 blocks and 7 s after the lie**, 597,984 gas. The `Adjudicator` re-verified alice's ML-DSA-87 signature with `pqcVerify`, re-executed the transfer and found the wrong post root. Batch 2 was rejected. The 5 QOR bond was slashed: 2.5 QOR to watcher-1, 2.5 QOR into the escrow (now 9.5 QOR) | `0x9f84b77166669c965e7496cad00531b8e7f0346b0a77c51979f7847da6673511` |
| 18 | The sequencer posts a new 5 QOR bond, since a rejection leaves it unable to submit | `0x932678f3d57985fb06a8b6150ce2e9dbe8478339453a5f66bb326a45935c2582` |
| 19 | **Freeze drill.** watcher-1's ML-DSA-87-signed alarm (reason 3, manual) freezes payouts for 6 hours. A `processQueue` attempt then reverted in simulation | `0x37ef42d11be9ffc3575e243b5f96ef56ed7a10c5977b8c4c2974cc94da17e7f8` |
| 20 | Both watchers sign a resume for that freeze, which lifts it. One watcher alone cannot | `0x4af56243c6c66131f25752c1f22454e28da39ac3c8b904a7d16009eb0a81a428` |
