# Evidence

Every claim in this repository has a row here. All rows are on QoreChain testnet `qorechain-diana` (EVM chain id 9800).

To check a row yourself:

- **EVM rows** (`0x…` hashes): `cast receipt <hash> --rpc-url https://evm-testnet.qore.host`. The explorer cannot look up EVM hashes.
- **Native rows** (upper-case hashes): `https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/<hash>`.

Contracts:

| | Version 1 (rows 1 to 31) | Version 2, drill deployment (rows 32 to 50) | Version 2, main deployment (rows 51 on) |
|---|---|---|---|
| `ExitGovernor` | `0x88be752256e55141d13d07b046f26b15b7febdf6` | `0x2a668c9d703654327ab9b20e99c16188c989d06b` | `0x0a58b30e71704d427ed06e7a6b9da112299dcad7` |
| `Adjudicator` | `0x799af5a2cf32797e5a4da69f65919f95cc11ebba` | `0x33decd319c48ee8546c730439e0c4bb5687179f8` | `0x20f2b6be153fdcfc28eac631483e8a98759b06ee` |

The drill deployment is version 2 with every clock in minutes (`deployments/diana-drill.json`): a 5-minute challenge window for an attested batch, 15 minutes for one nobody attested, a 10-minute freeze, and a hatch after 10 minutes.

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

## Version 2 on the drill deployment, 20 Nov 2026

Every row is on the drill deployment's contracts above. The services ran as `DEPLOYMENT=diana-drill`; their logs are in `.state/diana-drill/logs`.

| # | What | Transaction |
|---|---|---|
| 32 | The chain admits a gas limit above the public RPC's 5,000,000-gas simulation cap, and charges at least half of any limit: a 6,000,000-gas probe was charged 3,000,000 | `0xd7633a69ac614c52a657f6d0a8c9e141ec0b7d84f811d3b0f4c9641aa77b9ba2`, `evidence/2026-11-20-gas-limit-probe.txt` |
| 33 | The version 2 `ExitGovernor` deploys with a set limit of 6,500,000 and uses 5,014,373 gas, block 10,434,810. It binds the sequencer's, both watchers' and the auditor's ML-DSA-87 keys | `0x679f20b5a486d8fde7b3aae9a89fd8fc89f78c909ff49c1fc7cf6b7cef1beb9d` |
| 34 | alice deposits 1 QOR and bob 0.5 QOR. Batches 0 and 1 take them from the inbox; each states its books (1 QOR, then 1.5 QOR in accounts, nothing sent out). Both watchtowers verify each within 3 s, and watcher-1 vouches for each with its ML-DSA-87 signature | `0xa619c3a377a3a06dbf7475efab69a31dd292f4233c16c3156c8682617eded549`, `0xf14e3877cdb741c2342132af400a2d75f6fdda3c7fcd1512401db59323db40e8`, attestation `0xcf6550db156ae90421e07729cb40c797b78d657d2200a93634c0080ec8098466` |
| 35 | **Exits to another address.** alice signs a 0.2 QOR transfer to bob and a 0.3 QOR exit to the auditor's address; batch 2 holds both (books: 1.2 QOR in accounts + 0.3 QOR sent out) | `0x3d25f911ee37b4d4e5627a3950accefe1940254c2ecdf3e5772197fd7affbf87` |
| 36 | **A forced exit.** bob signs a 0.1 QOR exit to the auditor; watcher-1 queues it on chain as inbox entry 2, where the contract checks bob's ML-DSA-87 signature. The sequencer's next batch, 3, takes it 10 s later | `0xa1d927fc5656e50fbcc2bc04f1b415d0c44e66b022d377c78fd690d6c1f510f9`, `0xec41ba4614944a60b187dafe64997fa1977e13e620edffa32ce52c24215ebcd7` |
| 37 | **Payouts claimed and paid.** Batches 2 and 3, vouched for, are final 5 minutes after they landed. The keepers claim both payouts within 30 s of finality, each proven as a transition of its batch; the claims name the destination and amount, not the sender. The budget pays them in four payouts of 0.1 QOR | claims `0x90d54ef623545743cbbcd542bb3a51128c8f6c6e69df35f54a17002089b88a23`, `0xf60887f22d206275c7ce0649b82bcc22da98fc02cf819dab193589c99098ca0e`; payouts `0xbae72a88a4ef7bdd4764dcedc263f1d24595364cea3086f4a4f336260e53f3df`, `0x09116acb396246b9a7ecd180211c1442d3522c1d55e468d2b8b7ff084961514e`, `0x9c9d007c744dafe3bcc33c1f68a7680640d6a9d62e9cf8b4d2b67148a1fc2e92`, `0xfed4f6119c188f1ea711fbb3795bd70d43ff27bedbcd5fdb43226d21277a716b` |
| 38 | **Drill "mint", with every watcher off.** The real sequencer key signs batch 4: alice's genuine transfer, in a batch whose accounts root also credits the sequencer 3 QOR, with totals that still balance. The contract accepts it. 337 s after it landed, past the 5-minute window, it is still not final: nobody vouched for it, so it waits 15 minutes | `0x2494cb957955ec051da9a5ebb48a20c5e1b37d4a6863870e14bafbf94d4daee0` |
| 39 | The watchtowers restart. watcher-1 proves batch 4 wrong 370 s after it landed (reason 2, a wrong state), with a fraud proof that re-checks alice's signature through `pqcVerify` and re-runs her transfer. The contract drops the batch and slashes the 1 QOR bond, half to watcher-1 | `0x46d50a47c4db140a3bc2c116ad3bbce21eadb22dd4dfede21679ff37417256d3` |
| 40 | **A flaw, fixed.** watcher-2 sent the same proof one block later; it reverted and cost 306,737 gas. Watchers after the first now wait their turn and send only if the batch is still live (row 42) | `0x794457382199183068aeafe3d8fc1a4d10ee2cc3162a9b189e97d37ff7bea1ba` |
| 41 | **Drill "redirect".** After a new bond, the real sequencer key signs a batch with alice's genuine 0.1 QOR exit to the auditor, whose payout the batch sends to the sequencer | bond `0x754547e027373e41b72a69a45485e48d25e6b5fb5d1198ebdb8c30e026314717`, batch `0x5b0ebb80081cefc66e6e1105314943081ed52c8e60761b7680e6908dfe755c66` |
| 42 | watcher-1 proves it wrong 6 blocks (8 s) after it landed, with reason 9, a payout to the wrong address; the bond is slashed. watcher-2 waited its turn, found the batch gone and sent nothing | `0x2c3ddf1e4b98fe721b9256533b90036c80a7f277a07c121a6867bf567ffeaa69` |
| 43 | **No forced reveal of a vouched-for batch.** watcher-1 vouches for honest batch 4. watcher-2 then signs a "data unavailable" alarm about it. Payouts freeze, but the transaction emits only `AlarmRaised`: no reveal is demanded, and the batch's data stays sealed | bond `0x1fbf1c584b4a2fadd58cd5dbceff98c21c5e50e7c59d76b8fc2e66e458d80b2b`, batch `0x482d5f096e26050267708f5b2aa0c4b22bce28ad28f17f1ef946556317ad3919`, attestation `0x5ea2475eb1b33a343dd073120473f213e82ab6bbb25edd975d100bc6a3653ad4`, alarm `0x60d8129f111ace8690ce062f77db82ac40d4ab9542adf03e2a467dc790a9c8ba` |
| 44 | With the watchers off, the sequencer posts batch 5, which nobody vouches for. The same alarm about it emits `RevealDemanded`, and the sequencer reveals the data 4 blocks later. **A flaw, fixed:** before this, nothing in the services answered a reveal demand, in version 1 or 2, so an honest sequencer would have lost its bond | batch `0xc4757831a5ff7d9a2f514c0ffbf8a879615a7e4fe3a0a3612b64abdb9b36f56f`, alarm `0xe5ee7470cfe34e861f86925917ead13fb9c26df2e41745535db29289e7b919b5`, reveal `0x6c5a6fdf4729f9ca71f79394a70a8d5aef0ed084023f0061cc399294ea29b042` |
| 45 | Both watchers' ML-DSA-87 signatures lift the freeze | `0x38e1a6599de34dc5428f144a328101ad6ae5eb0ad5bab72339f2fb99b659821a` |
| 46 | **Drill "books".** The real sequencer key signs the mint batch again, with the supply raised to match, so the books no longer equal what was deposited. Simulated against the live contract at block 10,436,066, `submitBatch` reverts with `Unbalanced(1.5 QOR deposited, 4.1 QOR in accounts, 0.4 QOR sent out)`, so nothing is sent | `DEPLOYMENT=diana-drill npx tsx src/cli.ts drill books alice bob 0.05` |
| 47 | **Sign-in.** On the sequencer and on a watchtower: bob signs in with his registered key and reads his own account. With his session, alice's account is refused (403); with none, refused (401); a sign-in for alice signed with bob's key is refused (403); one that lasts a week is refused (400) | `.state/diana-drill/logs`, 13:45 UTC |
| 48 | **The page, version 2.** At `?deployment=diana-drill`, the board shows the books, the batches vouched for, the inbox and both watchtowers agreeing with the chain's state. The payout receipt for transition 0 of batch 3, opened by a watchtower, passes all five checks in the browser; with the amount raised by 1 uqor, the transition check fails | page at `localhost:5173`, 13:37 UTC |
| 49 | **The escape hatch.** The sequencer is stopped. alice deposits 0.1 QOR (inbox entry 3), and bob signs a 0.05 QOR exit that watcher-1 queues on chain (inbox entry 4), with his nonce from watcher-1's verified copy. 10 minutes after the deposit, with every batch final, watcher-2's keeper opens the hatch: from then on the contract refuses batches, deposits, forced exits and attestations | deposit `0x09a7144e87fcbe6ec5a1f6b08838150107ef45ee2ccdfe6857b26f7172b896b9`, forced exit `0x843f928550bd2e1542f45fd1e6b0ac53c1fbdd26401b74c605ecff9b39fdbca8`, hatch `0xb616dd1f29b3603794f9e6aa55ac6a2a8244953f28aa1a7ad6b144ad5a381bdf` |
| 50 | Within 42 s, watcher-1's keeper queues each account's whole balance in the last batch's state, each paid to the account itself (alice 0.5 QOR, bob 0.6 QOR; his forced exit, which no batch took, needs nothing more), and refunds alice's 0.1 QOR deposit, which no batch took. The budget starts paying them | `0x7d2422ac6bee89c9f8241bc3496a024d836db38402fcc91e4a37ead67d51ebb6`, `0xf3e6175de5c54b0ca1b534b8e2b3ae4beb54142711ca2b097d51947108d748d9`, `0x98f1feab62e1fd7a856f9db2b5dd0e8df281027f47cb78d379372ab7b74eb154`, first payout `0x7bff3b3527b2a4f088a55fe5a0023bebcd8e45cbeb98ec25ae38ddbe9a89efa2` |

## Version 2 on the main deployment, 20 Nov 2026

The main deployment's clocks (`deployments/diana-v2.json`): an hour to challenge a batch a watcher vouched for, a day for one nobody did, a 6-hour freeze, and a hatch after 2 hours. Its services run as `DEPLOYMENT=diana-v2`, with logs in `.state/diana-v2/logs`.

| # | What | Transaction |
|---|---|---|
| 51 | The main `ExitGovernor` deploys in 5,014,409 gas, block 10,436,268, bonded with 5 QOR. It binds the sequencer's, both watchers' and the auditor's ML-DSA-87 keys | `0xe75e430b5e2a51d3884eb712bc7a4de7dfbbf4cecea890430c3fd2ea911cb318` |
| 52 | alice deposits 2 QOR and bob 1 QOR; batches 0 and 1 take them. alice signs a 0.25 QOR transfer to bob (batch 2), an exit of 0.5 QOR to herself and bob an exit of 0.25 QOR to the auditor's address (batch 3; books: 2.25 QOR in accounts + 0.75 QOR sent out = 3 QOR deposited). Both watchtowers verify each batch within 5 s, and watcher-1 vouches for each | deposits `0xbb443b82cc9bfcea41e1a4188a918d7c507774d8d50f421ca60ab31cc37d6dd2`, `0xcb5ffcb30005d56b5fc3504624fbb65cd32e0032bcab2ef9a12f3c13ed94ff0e`; batch 3 `0x77c98aca8f339f9ef6507bcb8dec2c9dab40de674057abc5c07cf9da7f378053`, its attestation `0x6d106ba2ebd0b7497eb6304eb4665c50181c4e1238948b4a86e293522cb10bc9` |
| 53 | Batch 3 is final an hour after it landed, at 14:54:13 UTC by chain time. watcher-2's keeper claims both payouts within 20 s (the first in a block stamped 14:54:27), and pays the first 0.2 QOR, a full bucket, at 14:54:37 | claims `0x1181f466593fc5df0093ccbb74b1c19d187a128a16176b6635ce1f2129ecf309`, `0xc3e870ef1d52212ba07d543dfaaf8055a219ae19848cf165374d1a42d6463862`; payout `0x2751c4ba2309ba2c32eb3450866d5260ef5d608f892e2af373f9b4cf41949de5` |
| 54 | **The main queue empties.** Four payouts between 14:54:40 and 15:11:32 UTC pay both exits in full: alice's 0.5 QOR to herself and bob's 0.25 QOR to the auditor's address. The escrow is now 2.25 QOR, exactly what the accounts hold. The hashes are the first and last payouts | `0x2751c4ba2309ba2c32eb3450866d5260ef5d608f892e2af373f9b4cf41949de5`, `0xe114f4e05c99f2fcf3356ad8dc34e848c42f8a152f584397896d133b7f398cc0` |
| 55 | **The drill deployment empties through the hatch.** Thirteen payouts between 13:58:23 and 15:04:31 UTC pay the hatch exits and the refund, 1.2 QOR, each capped by the budget, the last one only what was left. Every account's balance has left the closed rollup. The escrow keeps 1 QOR: the escrow's half of the two slashed bonds, which no account owns | `0x7bff3b3527b2a4f088a55fe5a0023bebcd8e45cbeb98ec25ae38ddbe9a89efa2`, `0x72a5807b96bbbc060465c2896f63f360e27e3a5572ba7e3663ee5b1160ce2a1a` |
