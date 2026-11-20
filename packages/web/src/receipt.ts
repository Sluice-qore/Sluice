import { buildReceipt, readReceipt, receiptJson, verifyReceipt } from "@exitgov/core";
import type { AccountProof, Address, Opening, Receipt } from "@exitgov/core";
import { latestFinalBatch } from "./board.js";
import { api, client, config } from "./config.js";
import { esc } from "./format.js";

let current: Receipt | null = null;

const revive = (o: Opening): Opening => ({ ...o, payAmount: BigInt(o.payAmount) });

/** A payout receipt: the transition opening from a watchtower, the header and signature from the chain. */
export async function checkPayout(out: HTMLElement, batch: bigint, index: number, tamper: boolean): Promise<boolean> {
  out.innerHTML = "<p>Fetching the payout and its batch…</p>";
  for (const url of config.watchtowerApis) {
    try {
      const { opening } = await api<{ opening: Opening }>(url, `/payout?batch=${batch}&index=${index}`);
      current = await buildReceipt(client, { rollup: config.rollup, chainId: config.chainId, deployBlock: config.deployBlock, batch, payout: revive(opening) });
      await show(out, current, tamper, `opening served by ${url}; header, key and signature read from the chain`);
      return true;
    } catch {
      // ask the next watchtower
    }
  }
  out.innerHTML = `<p class="bad">No watchtower could serve transition ${index} of batch ${batch} as a payout. You can still check a receipt file.</p>`;
  return false;
}

/** An account receipt at the newest final batch, which needs the account's own sign-in at the watchtower. */
export async function checkAccount(out: HTMLElement, account: Address, token: string, url: string, tamper: boolean): Promise<void> {
  out.innerHTML = "<p>Fetching your state proof and its batch…</p>";
  const final = await latestFinalBatch();
  const at = final >= 0n ? `?batch=${final}` : "";
  const { batch, proof } = await api<{ batch: string; proof: AccountProof }>(url, `/proof/${account}${at}`, undefined, token);
  const p = { ...proof, balance: BigInt(proof.balance), nonce: BigInt(proof.nonce) };
  current = await buildReceipt(client, { rollup: config.rollup, chainId: config.chainId, deployBlock: config.deployBlock, batch: BigInt(batch), account: p });
  await show(out, current, tamper, `your proof from ${url}; header, key and signature read from the chain`);
}

export async function checkFile(out: HTMLElement, file: File, tamper: boolean) {
  current = readReceipt(await file.text());
  await show(out, current, tamper, `from ${file.name}`);
}

export function download() {
  if (!current) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([receiptJson(current) + "\n"], { type: "application/json" }));
  const what = current.kind === "account" ? current.account.account.slice(0, 8) : `transition${current.payout.index}`;
  a.download = `exitgov-receipt-batch${current.batch.index}-${what}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function show(out: HTMLElement, r: Receipt, tamper: boolean, source: string) {
  const uqor = 10n ** 12n;
  const checked: Receipt = !tamper
    ? r
    : r.kind === "account"
      ? { ...r, account: { ...r.account, balance: BigInt(r.account.balance) + uqor } }
      : { ...r, payout: { ...r.payout, payAmount: BigInt(r.payout.payAmount) + uqor } };
  out.innerHTML = "<p>Checking…</p>";
  const checks = await verifyReceipt(client, checked);
  const failed = checks.filter((c) => !c.ok).map((c) => c.id);
  const verdict =
    failed.length === 0
      ? `<p class="ok"><b>Valid: ${r.kind === "account" ? "this balance is settled" : "this payout is settled"}.</b>`
      : failed.length === 1 && failed[0] === "final"
        ? `<p class="warn"><b>Not final yet.</b> Every other check passes; the batch can still be challenged, so ask again when its window closes.`
        : `<p class="bad"><b>Refused.</b>`;
  const subject = r.kind === "account" ? `account <code>${esc(r.account.account)}</code>` : `transition ${r.payout.index}`;
  const changed = tamper ? `, with the ${r.kind === "account" ? "balance" : "amount"} raised by 1 uqor before checking` : "";
  out.innerHTML = `
    ${verdict} Batch ${r.batch.index}, ${subject}${changed}.</p>
    <ul class="checks">${checks
      .map((c) => `<li><span class="pill ${c.ok ? "ok" : "bad"}">${c.ok ? "PASS" : "FAIL"}</span> ${esc(c.name)} <small>${esc(c.detail)}</small></li>`)
      .join("")}</ul>
    <p class="note">Source: ${esc(source)}. The signature is checked in this browser with @noble/post-quantum; only public chain data is read.</p>`;
}
