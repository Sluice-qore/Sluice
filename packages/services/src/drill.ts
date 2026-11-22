import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { bytesToHex, hexToBytes } from "viem";
import {
  batchText,
  commitment,
  draftBatch,
  encodePlaintext,
  exitText,
  finishHeader,
  KIND_DEPOSIT,
  KIND_EXIT,
  KIND_TRANSFER,
  plaintextHash,
  signText,
  stepLeaf,
  transferText,
  transitionsRoot,
  ZERO32,
  ZERO_ADDRESS,
} from "@exitgov/core";
import type { Address, Step, UserTx } from "@exitgov/core";
import { publicClient, read, write } from "./chain.js";
import { diana, STATE_DIR } from "./config.js";
import type { Deployment } from "./config.js";
import type { Actor } from "./keys.js";
import { BoundKeys, Ledger, sealBatch, stringify } from "./rollup.js";

const MINT = 3n * 10n ** 18n;
const blind = () => bytesToHex(randomBytes(32));

export type DrillKind = "mint" | "redirect" | "books" | "cap" | "end" | "data" | "unrevealed" | "readers";

/** Where a drill keeps the batch it submitted, so its lying payout can be claimed later as a thief would. */
export const drillFile = (index: bigint) => resolve(STATE_DIR, "drills", `batch-${index}.json`);

/**
 * A staged attack with the active sequencer's real key; `name` is that operator's key name. "mint": a genuine transfer from `from`, in a batch
 * whose accounts root also credits the sequencer 3 QOR; the totals still balance, so the contract
 * accepts it. "redirect": a genuine exit from `from` to `to`, whose payout the batch sends to the
 * sequencer instead. "cap": a genuine transfer past `from`'s spending cap, applied as if an hour had
 * passed and its allowance had refilled, in a batch stamped with the real time. Each batch is
 * self-consistent, so only re-executing it exposes it. "books": the mint again, with the supply
 * raised to match, so the totals no longer equal what was deposited; the contract refuses it on
 * submission, and nothing is sent. "end": an honest transfer under a header whose accounts root the
 * transfer does not reach. "data": an honest transfer whose sealed plaintext does not rebuild the
 * header's transitions root. "unrevealed": an honest transfer sealed as bytes nobody can open, and
 * never revealed when a watcher demands it.
 * Stop the sequencer service first: both would submit the next batch.
 */
export async function lyingBatch(d: Deployment, name: string, seq: Actor, from: Actor, kind: DrillKind, to: Address, amount: bigint) {
  const keys = await BoundKeys.for(d.rollup);
  const ledger = new Ledger(d, seq, name, keys);
  await ledger.sync();
  const state = ledger.state;
  await keys.load([from.evm]);
  const [index, inboxStart, block] = await Promise.all([
    read(d.rollup, "batchCount") as Promise<bigint>,
    read(d.rollup, "headInboxEnd") as Promise<bigint>,
    publicClient.getBlock(),
  ]);
  const headTime = index === 0n ? 0n : ledger.saved(index - 1n)!.header.time;
  const time = block.timestamp > headTime ? block.timestamp : headTime;
  const nonce = state.get(from.evm).nonce;
  const txKind = kind === "redirect" ? KIND_EXIT : KIND_TRANSFER;
  const text = (kind === "redirect" ? exitText : transferText)(d.rollup, from.evm, to, amount, nonce);
  const tx: UserTx = { kind: txKind, from: from.evm, to, amount, nonce, ref: ZERO32, signature: signText(from.pq, diana.chainId, text) };
  const salt = bytesToHex(randomBytes(32));
  const appliedAt = kind === "cap" ? time + 3600n : time;
  const draft = draftBatch(state.clone(), keys.rules(), { index, inboxStart, inbox: [], txs: [tx], salt, maxTxs: 16, time: appliedAt, blind });
  if (draft.steps.length !== 1) throw new Error(`the transaction was not valid even then: ${draft.rejected[0]?.reason}`);
  if (kind === "cap" && state.reason(tx, time, keys.rules(), true) === null) throw new Error("the transfer is within the cap now; choose a larger amount");

  const honest = draft.steps[0]!;
  let step: Step = honest;
  if (kind === "redirect") {
    step = { ...honest, payTo: seq.evm };
  } else if (kind === "mint" || kind === "books") {
    const minted = state.clone();
    const s = blind();
    minted.applyInbox(
      { kind: KIND_DEPOSIT, index: 0n, account: seq.evm, inner: 0, to: ZERO_ADDRESS, amount: MINT, nonce: 0n, data: commitment(seq.evm, s), time: 0n, opening: { recipient: seq.evm, salt: s } },
      time,
      blind(),
      keys.rules(),
    );
    const supply = kind === "books" ? honest.post.supply + MINT : honest.post.supply;
    step = { ...honest, post: { ...honest.post, accountsRoot: minted.opening().accountsRoot, supply } };
  }
  const plaintext = encodePlaintext([step]);
  // "readers" seals to the operators only, whose keys come first in kemKeys, leaving the readers out.
  const recipients = d.kemKeys!.map((k) => hexToBytes(k)).slice(0, kind === "readers" ? 1 + d.watchers.length : undefined);
  const sealed = kind === "unrevealed" ? bytesToHex(randomBytes(4096)) : sealBatch(d.rollup, index, recipients, salt, plaintext);
  const leaf = kind === "data" ? stepLeaf({ ...step, payAmount: step.payAmount + 10n ** 12n }, 0) : stepLeaf(step, 0);
  const header = finishHeader(
    {
      ...draft,
      header: {
        ...draft.header,
        ...step.post,
        accountsRoot: kind === "end" ? bytesToHex(randomBytes(32)) : step.post.accountsRoot,
        time,
        transitionsRoot: transitionsRoot([leaf]),
        plaintextHash: plaintextHash(salt, plaintext),
      },
    },
    sealed,
  );
  const signature = signText(seq.pq, diana.chainId, batchText(d.rollup, header));
  const receipt = await write(seq, d.rollup, "submitBatch", [header, bytesToHex(seq.pq.publicKey), signature, sealed]);
  mkdirSync(dirname(drillFile(index)), { recursive: true });
  writeFileSync(drillFile(index), stringify({ header, salt, plaintext }));
  return { index, receipt, honest, lie: step };
}
