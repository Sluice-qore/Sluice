import { buildReceipt, readReceipt, receiptJson, verifyReceipt } from "@exitgov/core";
import type { AccountProof, Address, Receipt } from "@exitgov/core";
import { api, client, config } from "./config.js";
import { esc } from "./format.js";

let current: Receipt | null = null;

/** Builds a receipt from the chain plus a watchtower's state proof, then checks it here. False when no proof was found. */
export async function checkFromChain(out: HTMLElement, account: Address, batch: bigint, tamper: boolean): Promise<boolean> {
  out.innerHTML = "<p>Fetching the proof and the batch…</p>";
  let proof: AccountProof | null = null;
  let source = "";
  for (const url of config.watchtowerApis) {
    try {
      proof = (await api<{ proof: AccountProof }>(url, `/proof/${account}?batch=${batch}`)).proof;
      source = url;
      break;
    } catch {
      // ask the next watchtower
    }
  }
  if (!proof) {
    out.innerHTML = `<p class="bad">No watchtower could serve a proof for ${esc(account)} at batch ${batch}. You can still check a receipt file.</p>`;
    return false;
  }
  current = await buildReceipt(client, { rollup: config.rollup, chainId: config.chainId, deployBlock: config.deployBlock, batch, proof });
  await show(out, current, tamper, `proof served by ${source}; header, key and signature read from the chain`);
  return true;
}

export async function checkFile(out: HTMLElement, file: File, tamper: boolean): Promise<boolean> {
  current = readReceipt(await file.text());
  await show(out, current, tamper, `from ${file.name}`);
  return true;
}

export function download() {
  if (!current) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([receiptJson(current) + "\n"], { type: "application/json" }));
  a.download = `exitgov-receipt-batch${current.batch.index}-${current.account.account.slice(0, 8)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function show(out: HTMLElement, r: Receipt, tamper: boolean, source: string) {
  const checked: Receipt = tamper ? { ...r, account: { ...r.account, exitTotal: BigInt(r.account.exitTotal) + 10n ** 12n } } : r;
  out.innerHTML = "<p>Checking…</p>";
  const checks = await verifyReceipt(client, checked);
  const failed = checks.filter((c) => !c.ok).map((c) => c.id);
  const verdict =
    failed.length === 0
      ? `<p class="ok"><b>Valid: this exit total is settled.</b>`
      : failed.length === 1 && failed[0] === "final"
        ? `<p class="warn"><b>Not final yet.</b> Every other check passes; the batch can still be challenged, so ask again when its window closes.`
        : `<p class="bad"><b>Refused.</b>`;
  out.innerHTML = `
    ${verdict} Batch ${r.batch.index}, account <code>${esc(r.account.account)}</code>${tamper ? ", with the exit total raised by 1 uqor before checking" : ""}.</p>
    <ul class="checks">${checks
      .map((c) => `<li><span class="pill ${c.ok ? "ok" : "bad"}">${c.ok ? "PASS" : "FAIL"}</span> ${esc(c.name)} <small>${esc(c.detail)}</small></li>`)
      .join("")}</ul>
    <p class="note">Source: ${esc(source)}. The signature is checked in this browser with @noble/post-quantum; only public chain data is read.</p>`;
}
