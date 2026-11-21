import { buildReceipt, readReceipt, receiptJson, verifyReceipt } from "@exitgov/core";
import type { AccountProof, Address, Hex, Opening, Payment, Receipt } from "@exitgov/core";
import { latestFinalBatch } from "./board.js";
import { api, client, config } from "./config.js";
import { esc, qor, short } from "./format.js";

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
  const policy = Object.fromEntries(Object.entries(proof.policy).map(([k, v]) => [k, typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : v]));
  const p = { ...proof, balance: BigInt(proof.balance), nonce: BigInt(proof.nonce), policy: policy as AccountProof["policy"] };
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
  const what =
    current.kind === "account"
      ? current.account.account.slice(0, 8)
      : current.kind === "payout"
        ? `transition${current.payout.index}`
        : `payment-${current.payment.opening.txHash.slice(2, 10)}`;
  a.download = `exitgov-receipt-batch${current.batch.index}-${what}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** A proof of payment for a transfer this account signed, once its batch is final. */
export async function checkPayment(out: HTMLElement, tx: Hex, reference: string, tamper: boolean): Promise<boolean> {
  out.innerHTML = "<p>Fetching the payment and its batch…</p>";
  for (const url of config.watchtowerApis) {
    const res = await api<{ batch: string; opening: Opening; body: { from: Address; to: Address; amount: string; nonce: string; signature: Hex; pubkey: Hex } }>(
      url,
      `/payment/${tx}`,
    ).catch(() => null);
    if (!res) continue;
    const payment: Payment = {
      opening: revive(res.opening),
      from: res.body.from,
      to: res.body.to,
      amount: BigInt(res.body.amount),
      nonce: BigInt(res.body.nonce),
      reference,
      signature: res.body.signature,
      pubkey: res.body.pubkey,
    };
    current = await buildReceipt(client, { rollup: config.rollup, chainId: config.chainId, deployBlock: config.deployBlock, batch: BigInt(res.batch), payment });
    await show(out, current, tamper, `the transfer served by ${url}; header, keys and signatures checked against the chain`);
    return true;
  }
  out.innerHTML = `<p class="bad">No watchtower holds that transfer in a batch it verified yet.</p>`;
  return false;
}

async function show(out: HTMLElement, r: Receipt, tamper: boolean, source: string) {
  const uqor = 10n ** 12n;
  const checked: Receipt = !tamper
    ? r
    : r.kind === "account"
      ? { ...r, account: { ...r.account, balance: BigInt(r.account.balance) + uqor } }
      : r.kind === "payout"
        ? { ...r, payout: { ...r.payout, payAmount: BigInt(r.payout.payAmount) + uqor } }
        : { ...r, payment: { ...r.payment, amount: BigInt(r.payment.amount) + uqor } };
  out.innerHTML = "<p>Checking…</p>";
  const checks = await verifyReceipt(client, checked);
  const failed = checks.filter((c) => !c.ok).map((c) => c.id);
  const settled = { account: "this balance is settled", payout: "this payout is settled", payment: "this payment is settled" }[r.kind];
  const verdict =
    failed.length === 0
      ? `<p class="ok"><b>Valid: ${settled}.</b>`
      : failed.length === 1 && failed[0] === "final"
        ? `<p class="warn"><b>Not final yet.</b> Every other check passes; the batch can still be challenged, so ask again when its window closes.`
        : `<p class="bad"><b>Refused.</b>`;
  const subject =
    r.kind === "account"
      ? `account <code>${esc(r.account.account)}</code>`
      : r.kind === "payout"
        ? `transition ${r.payout.index}`
        : `${esc(short(r.payment.from))} paid ${qor(BigInt(r.payment.amount))} to ${esc(short(r.payment.to))} for “${esc(r.payment.reference)}”`;
  const changed = tamper ? `, with the ${r.kind === "account" ? "balance" : "amount"} raised by 1 uqor before checking` : "";
  out.innerHTML = `
    ${verdict} Batch ${r.batch.index}, ${subject}${changed}.</p>
    <ul class="checks">${checks
      .map((c) => `<li><span class="pill ${c.ok ? "ok" : "bad"}">${c.ok ? "PASS" : "FAIL"}</span> ${esc(c.name)} <small>${esc(c.detail)}</small></li>`)
      .join("")}</ul>
    <p class="note">Source: ${esc(source)}. The signature is checked in this browser with @noble/post-quantum; only public chain data is read.</p>`;
}
