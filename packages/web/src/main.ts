import type { Address } from "@exitgov/core";
import { renderBoard } from "./board.js";
import { config } from "./config.js";
import { esc } from "./format.js";
import { checkFile, checkFromChain, download } from "./receipt.js";
import { renderTimeline } from "./timeline.js";
import { connect, deposit, refresh, send } from "./wallet.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const fail = (el: HTMLElement, e: unknown) => (el.innerHTML = `<p class="bad">${esc((e as Error).message ?? e)}</p>`);

$("rollup").textContent = config.rollup;

async function loadBoard() {
  try {
    const board = await renderBoard($("board"));
    if (!input("r-batch").value && board.batchCount > 0n) {
      input("r-batch").value = String(board.latestFinal >= 0n ? board.latestFinal : board.batchCount - 1n);
    }
  } catch (e) {
    fail($("board"), e);
  }
}
async function loadTimeline() {
  try {
    await renderTimeline($("timeline"));
  } catch (e) {
    fail($("timeline"), e);
  }
}

$("receipt-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const account = input("r-account").value.trim().toLowerCase() as Address;
    if (await checkFromChain($("receipt"), account, BigInt(input("r-batch").value), input("r-tamper").checked)) {
      $<HTMLButtonElement>("r-download").disabled = false;
    }
  } catch (e) {
    fail($("receipt"), e);
  }
});
$("r-download").addEventListener("click", download);
input("r-file").addEventListener("change", async () => {
  const file = input("r-file").files?.[0];
  if (!file) return;
  try {
    await checkFile($("receipt"), file, input("r-tamper").checked);
  } catch (e) {
    fail($("receipt"), e);
  }
});

let walletTimer = 0;
$("connect").addEventListener("click", async () => {
  try {
    await connect($("wallet"));
    // A refresh that fails is retried by the next one.
    walletTimer ||= window.setInterval(() => refresh($("wallet")).catch(() => undefined), 15_000);
  } catch (e) {
    fail($("wallet"), e);
  }
});

const action = (form: string, fn: (out: HTMLElement) => Promise<void>) =>
  $(form).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const out = $("sign-out");
    out.innerHTML = "";
    try {
      await fn(out);
      await refresh($("wallet"));
    } catch (e) {
      out.insertAdjacentHTML("beforeend", `<p class="bad">${esc((e as Error).message)}</p>`);
    }
  });
action("deposit-form", (out) => deposit(input("d-amount").value, out));
action("send-form", (out) => send("transfer", input("s-to").value, input("s-amount").value, out));
action("exit-form", (out) => send("exit", "", input("e-amount").value, out));

loadBoard();
loadTimeline();
setInterval(loadBoard, 15_000);
setInterval(loadTimeline, 30_000);
