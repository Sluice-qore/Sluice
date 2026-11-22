import { renderBoard } from "./board.js";
import { config, deploymentName, rollup } from "./config.js";
import { syncEvents } from "./events.js";
import { esc } from "./format.js";
import { checkFile, checkPayment, checkPayout, download } from "./receipt.js";
import { renderTimeline } from "./timeline.js";
import { connect, deposit, exit, force, pay, refresh, requestLink, setPolicy } from "./wallet.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const fail = (el: HTMLElement, e: unknown) => (el.innerHTML = `<p class="bad">${esc((e as Error).message ?? e)}</p>`);

$("rollup").textContent = config.rollup;
$("deployment").textContent = deploymentName;
$("switch").innerHTML = config.deployments
  .filter((d) => d !== deploymentName)
  .map((d) => `<a href="?deployment=${esc(d)}">See ${esc(d)}</a>`)
  .join(" · ");
const span = (s: bigint) => (s % 3600n === 0n ? `${s / 3600n} hour${s === 3600n ? "" : "s"}` : `${s / 60n} minutes`);
Promise.all([rollup.read.challengePeriod(), rollup.read.slowPeriod()]).then(([fast, slow]) => {
  $("fast").textContent = span(fast);
  $("slow").textContent = span(slow);
});
if (deploymentName === "diana-v6-drill") {
  $("timeline-note").textContent =
    "Every event the contract, its operators contract, its promise court and its hatch have emitted, newest first. This deployment runs every clock in minutes, for drills: an operator's real key signs batches that lie, some while every watcher is away, and the contract has to repair what they did.";
}

// A payment request link: ?pay=<payee>&amount=<QOR>&ref=<text>
const request = new URLSearchParams(location.search);
if (request.get("pay")) {
  input("s-to").value = request.get("pay")!;
  input("s-amount").value = request.get("amount") ?? "";
  input("s-ref").value = request.get("ref") ?? "";
  $("pay-note").insertAdjacentHTML(
    "afterbegin",
    `<b>A payment request: ${esc(request.get("amount") ?? "")} QOR to ${esc(request.get("pay")!)}${request.get("ref") ? ` for “${esc(request.get("ref")!)}”` : ""}. Connect QoreX and sign below.</b> `,
  );
}

/** Prefills the receipt form with the newest claimed payout. */
async function prefill() {
  if (input("r-batch").value) return;
  const claimed = (await syncEvents()).filter((ev) => ev.eventName === "ExitClaimed").pop();
  if (claimed?.eventName !== "ExitClaimed") return;
  input("r-batch").value = String(claimed.args.batchIndex);
  input("r-index").value = String(claimed.args.position);
}

async function loadBoard() {
  try {
    await renderBoard($("board"));
  } catch (e) {
    fail($("board"), e);
  }
}
async function loadTimeline() {
  try {
    await renderTimeline($("timeline"));
    await prefill();
  } catch (e) {
    fail($("timeline"), e);
  }
}

$("receipt-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!input("r-batch").value || !input("r-index").value) {
    $("receipt").innerHTML = `<p class="warn">No payout has been claimed on this deployment yet. Enter a batch and a transition, or check a receipt file.</p>`;
    return;
  }
  try {
    const ok = await checkPayout($("receipt"), BigInt(input("r-batch").value), Number(input("r-index").value), input("r-tamper").checked);
    $<HTMLButtonElement>("r-download").disabled = !ok;
  } catch (e) {
    fail($("receipt"), e);
  }
});
$("r-download").addEventListener("click", download);
$("payment-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const ok = await checkPayment($("receipt"), input("p-tx").value.trim() as `0x${string}`, input("p-ref").value, input("r-tamper").checked);
    $<HTMLButtonElement>("r-download").disabled = !ok;
  } catch (e) {
    fail($("receipt"), e);
  }
});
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
action("deposit-form", (out) => deposit(input("d-amount").value, input("d-for").value, out));
action("request-form", async (out) => requestLink(input("q-amount").value, input("q-ref").value, out));
action("send-form", (out) => pay(input("s-to").value, input("s-amount").value, input("s-ref").value, out));
action("exit-form", (out) => exit(input("e-to").value, input("e-amount").value, out));
action("policy-form", (out) => setPolicy(input("g-cap").value, input("g-guardian").value, out));
action("force-form", (out) => force(input("f-to").value, input("f-amount").value, out));

loadBoard();
loadTimeline();
setInterval(loadBoard, 15_000);
setInterval(loadTimeline, 30_000);
