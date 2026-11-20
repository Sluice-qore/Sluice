# Threat model

What Exit Governor protects, whom it trusts for what, and what each attack achieves against the deployed design. "Measured" points to a row in [EVIDENCE.md](EVIDENCE.md).

## What is protected

1. QOR held in the `ExitGovernor` escrow.
2. Each user's balance and exit total inside the rollup.
3. The content of batches: who paid whom, and how much. On chain, only hashes and sealed bytes are public.
4. The ability to exit.

## Who is trusted for what

| Party | Trusted for | Not trusted for |
|---|---|---|
| QoreChain consensus | Ordering and including transactions; running `pqcVerify` and `pqcKeyStatus` correctly | Nothing more. Its validators sign with ed25519, which is classical |
| Sequencer | Liveness: including transactions and posting batches | Correctness. Every batch is checkable, and a wrong one costs its bond |
| Watchers (2, run by the team) | Being online within the challenge window, and not abusing the freeze. Relaying claims and paying the queue, which anyone else can also do | Moving funds. They cannot: a relayed claim and a payout go to the account, never the caller |
| The web page and its server | Showing the page's real code | The state it shows. Balances, events and finality are read from the chain; receipts are checked in the browser, and a wrong proof from a watchtower fails that check |
| Auditor | Nothing on chain | |
| Users | Their own keys | |

The safety of anything beyond the exit budget rests on **at least one honest watcher reacting within the one-hour challenge window**. That is the base assumption of every optimistic rollup. The budget is there for when it fails.

## Attacks

| Attack | What happens |
|---|---|
| Forge the sequencer's batch signature, including with a quantum computer | Refused. The contract checks ML-DSA-87 with `pqcVerify` against the key it snapshotted, with proven possession, at deployment |
| Forge a user's transaction | Needs the user's ML-DSA-87 key. A batch containing a forged transaction is rejected, because the fraud proof re-checks the signature on chain |
| Replay a signature on another chain or deployment | Refused. Every signed text names the contract, and the signing prefix names the chain (test `test_submit_refusesSignatureForAnotherChain`) |
| Sequencer key stolen, or the operator lies | The attacker can sign batches. A wrong batch can be proven wrong by anyone for one hour. **Measured:** a minting batch signed with the real key was challenged 5 blocks (7 s) later; the bond was slashed and half paid to the watcher (rows 16 and 17). If no watcher acts, see "Loss bound" |
| Sequencer withholds batch data or seals garbage | A watcher that cannot read a batch raises a signed alarm. That freezes payouts and starts a 30-minute reveal deadline. The batch and every later one cannot finalize meanwhile. With no reveal, anyone can reject the batch, which slashes the bond |
| Sequencer commits data that does not match its transitions | `challengeData` rebuilds the transitions from the revealed or decrypted plaintext and rejects the batch |
| Sequencer censors a user | **Not handled.** The user's balance stays in the rollup until the sequencer includes their exit. Forced inclusion and an escape hatch are the next piece of work |
| Sequencer stops | Exits already in final batches can still be claimed and paid, since anyone may call `claimExit` and `processQueue`. Other balances are stuck. This is the same gap as above |
| Watcher offline | A wrong batch can finalize. Exits from it leave no faster than the budget allows until a watcher notices and freezes. A second watcher reduces the risk; both are currently run by the team. **Measured:** the public RPC both watchers read from refused all their requests for 6 minutes and then 3 (row 29). That is well inside the one-hour window, but it lengthens the freeze reaction; a watcher on its own node avoids the dependency |
| A service's classical key stolen | The sequencer's and watchers' EVM windows admit calls to `ExitGovernor` only, within a value cap (20 and 2 QOR). Through the EVM lane the thief can do what the contract allows that address; batches, alarms and resumes still need the service's ML-DSA-87 key. Opening a wider window needs the hybrid signature too |
| Watcher compromised | It can freeze payouts for 6 hours and renew the freeze, and it can force a reveal that makes a batch public. It cannot move funds, resume, or drop a claim alone; those need every watcher. With a 2-of-2 quorum, one compromised watcher can stall exits indefinitely. This trades liveness for safety, on purpose |
| False challenges | A challenge that proves nothing reverts and costs only the challenger's gas. A challenger's own bad data (a wrong key, a proof that does not open) also reverts and never counts against the sequencer |
| Starving a challenge of gas so a decode "fails" | `challengeData` reverts when the decode ran out of gas instead of ruling fraud |
| An inactive or broken precompile | Any answer from `pqcVerify` that is not exactly 32 bytes reverts. **Measured:** on diana, malformed inputs return a clean `false`, never a revert (row 1). An inactive precompile cannot make an honest batch look fraudulent, or a forged one look valid |
| A payout recipient that refuses QOR, to block the queue | Its payment is credited for it to withdraw later, and the queue moves on (test `test_failedPayout_isCreditedAndQueueMovesOn`) |
| Reentrancy through a payout or a challenge reward | Guarded, with state written before the transfer and a 30,000-gas stipend |
| A user rotates their key in the x/pqc registry | Their rollup transactions stop verifying, because the contract keeps the key it bound first. Rotation is not supported in version 1 |
| A quantum attacker with a user's classical key | EVM transactions are signed with secp256k1 inside an EVM window. Such an attacker could send EVM transactions as the user while a window is open: deposit their QOR, or claim and process exits that pay the user anyway. They could not sign rollup transfers, exits, alarms or batches, which all need ML-DSA-87 |
| A quantum attacker against validators' ed25519 | Out of scope. Forging consensus would break every application on QoreChain, this one included |

## Loss bound

If a wrong batch finalizes because no watcher acted, the most that can leave before a freeze is:

```
burst + refill rate x time to freeze = escrow x (2% + 20%/hour x t)
```

- **With the measured reaction time:** for t = 7 s (the challenge reaction in row 17), that is about **2.04% of the escrow**. With the escrow at about 10 QOR, that is about 0.2 QOR.
- **Without any watcher:** the budget only slows the drain, to 20% of the escrow per hour.

This is arithmetic on the deployed parameters. Only the 7 s is a measurement.

## What is not post-quantum

- **EVM transactions:** signed with secp256k1 (see above).
- **Consensus:** validators sign with ed25519.
- **Hashing:** keccak-256 (state tree, transactions, commitments). Grover's algorithm leaves it about 128-bit preimage resistance, which is the margin hash-based roadmaps also rely on.
- **Sealing:** QoreSeal's ML-KEM-1024 alone. Recipients publish no X25519 key, so the envelopes use QoreSeal's explicit `mlkem` mode.

## What this does not prove

- **That watchers will be online.** Both are run by the team. A watcher must be a recipient of the sealed data, so watching is not open to anyone without a key.
- **That the parameters are right for real value.** The bond is 5 QOR, and the 2% / 20%-per-hour budget and 6-hour freeze are set to show the mechanism on testnet.
- **That the code is correct beyond its tests.** It has not been audited.
- **That any of this works on mainnet,** where the precompiles are inactive.
