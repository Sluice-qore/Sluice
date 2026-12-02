import { readBoard, renderLanding, renderLive, renderNetwork, renderOverview, span } from "./board.js";
import { config, deploymentName } from "./config.js";
import { syncEvents } from "./events.js";
import { esc } from "./format.js";
import { runGate } from "./gate.js";
import { checkFile, checkPayment, checkPayout, download } from "./receipt.js";
import { renderTimeline } from "./timeline.js";
import { connect, deposit, exit, force, pay, refresh, requestLink, setPolicy } from "./wallet.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const fail = (el: HTMLElement, e: unknown) => (el.innerHTML = `<p class="bad">${esc((e as Error).message ?? e)}</p>`);

const PAGES = ["overview", "activity", "account", "verify", "network"];
const TITLES: Record<string, string> = { overview: "Overview", activity: "Activity", account: "Account", verify: "Verify", network: "Network" };

let shown = "";

/** The landing page is #/ (and #/how, its explanation); the app's pages are #/<page>, and #/account/<tab>. */
function route() {
  const [, page = "", tab] = location.hash.split("/");
  const current = PAGES.includes(page) ? page : "home";
  if (current !== shown) window.scrollTo(0, 0);
  shown = current;
  document.body.dataset.view = current === "home" ? "home" : "app";
  document.querySelectorAll<HTMLElement>(".page").forEach((el) => el.classList.toggle("active", el.dataset.page === current));
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((el) => el.classList.toggle("active", el.dataset.nav === current));
  if (current === "account") showTab(tab ?? document.querySelector<HTMLElement>(".tabs button.active")?.dataset.tab ?? "deposit");
  if (page === "how") $("how").scrollIntoView();
  document.title = current === "home" ? "Sluice: payments that can't be drained" : `${TITLES[current]} · Sluice`;
}

function showTab(tab: string) {
  document.querySelectorAll<HTMLElement>(".tabs button").forEach((el) => el.classList.toggle("active", el.dataset.tab === tab));
  document.querySelectorAll<HTMLElement>(".panel").forEach((el) => el.classList.toggle("active", el.dataset.panel === tab));
}

document.querySelectorAll<HTMLElement>(".tabs button").forEach((el) => el.addEventListener("click", () => (location.hash = `#/account/${el.dataset.tab}`)));
window.addEventListener("hashchange", route);

// The landing page: the gate animates only while its hero is on screen; a clock; statements that rise into view.
runGate($<HTMLCanvasElement>("gate"), () => document.body.dataset.view !== "app" && scrollY < innerHeight);
const tick = () => ($("clock").textContent = `UTC ${new Date().toISOString().slice(11, 19)}`);
tick();
setInterval(tick, 1000);
const reveal = new IntersectionObserver((entries) => entries.forEach((e) => e.isIntersecting && e.target.classList.add("in")), { threshold: 0.3 });
document.querySelectorAll(".reveal").forEach((el) => reveal.observe(el));

const select = $<HTMLSelectElement>("deployment-select");
select.innerHTML = config.deployments.map((d) => `<option value="${esc(d)}"${d === deploymentName ? " selected" : ""}>${esc(d)}</option>`).join("");
select.addEventListener("change", () => {
  const url = new URL(location.href);
  url.search = new URLSearchParams({ deployment: select.value }).toString();
  location.href = url.toString();
});
$("rollup").textContent = config.rollup;
$("deployment").textContent = deploymentName;
if (deploymentName !== "diana-v7") {
  $("timeline-note").textContent =
    "Every event the contract, its operators contract, its promise court and its hatch have emitted, newest first. This deployment runs every clock in minutes, for drills: an operator's real key signs batches that lie, some while every watcher is away, and the contract has to repair what they did.";
}

// A payment request link: ?pay=<payee>&amount=<QOR>&ref=<text>, opened on the pay tab.
const request = new URLSearchParams(location.search);
if (request.get("pay")) {
  input("s-to").value = request.get("pay")!;
  input("s-amount").value = request.get("amount") ?? "";
  input("s-ref").value = request.get("ref") ?? "";
  $("pay-note").insertAdjacentHTML(
    "afterbegin",
    `<b>A payment request: ${esc(request.get("amount") ?? "")} QOR to ${esc(request.get("pay")!)}${request.get("ref") ? ` for “${esc(request.get("ref")!)}”` : ""}. Connect QoreX and sign below.</b> `,
  );
  if (!location.hash.startsWith("#/")) location.hash = "#/account/pay";
}
route();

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
    const b = await readBoard();
    renderOverview($("overview"), b);
    renderNetwork($("network"), b);
    renderLive($("live"), b);
    renderLanding($("landing-stats"), $("signal"), b);
    $("fast").textContent = span(b.fast);
    $("slow").textContent = span(b.slow);
  } catch (e) {
    fail($("overview"), e);
  }
}
async function loadTimeline() {
  try {
    await renderTimeline($("timeline"), $("recent"));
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
