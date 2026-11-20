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

## The web page and payouts, 20 Nov 2026

QoreX and MetaMask are browser extensions that do not run in a headless browser. For rows 21 and 22, a test driver stood in for them: it signed in Node with alice's keys and the same libraries (QoreSign's `signMessage`, the message-signing-v1 format QoreX's `signArbitrary` returns; a local secp256k1 account sending through the public RPC). Everything else was the page's own code, our services and the chain.

| # | What | Transaction |
|---|---|---|
| 21 | From the web page, alice deposits 1 QOR through an injected EVM wallet holding her account, block 10,425,766 | `0x9e18731f6653ff78b5dd35e7f3f11902211db8fd58adf9627aed7ca2a98276eb` |
| 22 | From the web page, alice signs a 0.25 QOR transfer to bob and a 0.25 QOR exit with her registered ML-DSA-87 key; the page showed the exact texts first. The sequencer accepted both. Batch 2, block 10,425,777, holds them and the deposit; both watchtowers verified it within seconds and agree on its root, `0x251b93d4…` | `0xed53dffb223b8385a9af9cf2c28e3efcd439439b0e47a64d4f7c10b6e6d31b23` |
| 23 | Batch 1 became final at 09:49:00 UTC by chain time. alice's settlement receipt for it passes all five checks, both from `exitgov verify` and in the browser on the web page. Raising her exit total by 1 uqor fails the state-proof check | `evidence/2026-11-20-alice-batch1-receipt.json` |
| 24 | alice claims her 2 QOR exit against batch 1, and bob his 1 QOR, each with a proof from watcher-1 | `0x93c6a347cd1f4aa508857323c485ab7e6638b6523a460726496f38b477d73b93`, `0xae16d8a9990a139822c104ac67e45031f800e8a165adbeacea46ca5a4bca51cc` |
| 25 | The budget pays the queue in order: 0.21 QOR, then 0.197225 QOR sent by watcher-2's keeper, then 0.018503 QOR. Each payout is capped by what the bucket held. With the keepers staggered (row 28), each payout is a full bucket: 0.201485 QOR by watcher-2, then 0.193313 and 0.185144 QOR by watcher-1 | `0xa4a376f06095e2f141e20806a10108fad3766a2e6f56a57f2610f1c1fd0ae490`, `0x57274fe5a6af30aed664b319628093b8631266216a3078dc2d40846471f0e1bb`, `0xf73a9f62f432f657dad1652ff1c99e79e82fabc142cd76566149eae9bc076a43`, `0x5f728652bcfc97901a0d27d255b56605e7118e0ef422d2bc3f7611f5ecc45ec8`, `0xcdf1cd9932b88f5305c776df50cf8acc685ee7d6be45b8043b7ad2d5823b6c73`, `0x9ad41f2a34318edde228a3eb77e24624c7ce8fa4f3e4746caa9c0d96c4a57b60` |
| 26 | Once batch 2 is final (10:40:55 UTC by chain time), alice claims her 0.25 QOR exit from the web page. The page asked watcher-1, which proved her exit total against batch 2 from its own verified state and paid the gas; the contract pays the claim to alice, not to the watchtower. It is claim 2, queued behind alice's and bob's batch-1 claims | `0x8a8763455773731ecdf6cc326ab4b423a4eb63cb3e0693ca178ac678cc7f6317` |
| 27 | The sequencer, watcher-2 and watcher-1 replace their EVM windows with ones narrowed to the `ExitGovernor` address (20, 2 and 2 QOR of value plus fees) | `9233D7F70CE04AABF301872EC2CBAC9B2E4791F63917882ECC1C673810DD7A5E`, `B8F2EA86588BCA18625C5FF1594011E46EA6C9CA6BA3DCB6BFF48F566F3D9BE3`, `F9A76AB8DC6395A76B6DC394CBD91D4FD88D64BF4E272F31247DC19388003346` |
| 28 | **A flaw, fixed.** Both watchtowers' keepers fired in the same second. watcher-1's payout came second and paid nothing, at the cost of its gas. Keepers now start 20 s apart and pay only a nearly full bucket or a payout that empties the queue | `0x35a5dd726727db2186dbb5ed79913f283af253f162c3954e0e1c8cec48980941` |
| 29 | The public EVM RPC refused every request from the sequencer and both watchtowers from 09:41 to 09:47 UTC and from 10:01 to 10:04, while blocks kept coming every 1.43 s (blocks 10,425,766 to 10,426,950). The exits job noticed batch 1's finality only at 10:04:48. The services log HTTP status codes since then | `.state/logs`, block timestamps |
| 30 | The sequencer's `/bind`, behind the page's "Bind my key", binds the auditor, an account with a registered key that never deposited. For an address without a registered key it answers why the contract refused, and a second call for the auditor sends nothing | `0xe75f035fe9d1b814f522dd980bbd4cf12e8c6418a6b9daf67785da93406aa831` |
| 31 | **The queue empties.** 33 payouts between 10:05:13 and 11:51:13 UTC (blocks 10,426,797 to 10,431,246) pay all three claims in full and in order: alice's 2 QOR, bob's 1 QOR, then alice's 0.25 QOR. That is 3.25 QOR in 1 h 46 min, each payout capped by what the bucket held. The escrow is now 7.25 QOR: 8 QOR of deposits and 2.5 QOR of slashed bond, less the 3.25 QOR paid. The three hashes are the payouts that completed each claim | `0x611d272e5fd55ffb0b92ab57204323e7797886efa9a81c14f902eb6960830ed8`, `0xf5a8e6f2ab4f17e47355712a65832dd61f81fa3a727ceb5c52ce19b4a97eee69`, `0x98d64349e1f3a7e34adb8d0af2ec2dd1ef5f9b38106a77aed789a1e70d058eb0` |
