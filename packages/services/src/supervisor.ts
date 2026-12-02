import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { basePort, DEPLOYMENT, loadDeployment, readerPort, STATE_DIR } from "./config.js";
import { keyNames, loadActor } from "./keys.js";

/** A service that stayed up this long has its restart delay reset. */
const HEALTHY_MS = 10 * 60_000;
const MAX_DELAY_MS = 60_000;
const START_GAP_MS = 15_000;

const log = (msg: string) => console.log(`${new Date().toISOString()} up ${msg}`);

interface Service {
  name: string;
  args: string[];
  child?: ChildProcess;
  started: number;
  failures: number;
}

/**
 * Runs every service of the deployment whose key we hold: the first sequencer, a watchtower with
 * its standby sequencer for each watcher, and a watchtower for each reader. A service that exits, for instance because the
 * public RPC or REST API did not answer while it started, is restarted after 1 s, then 2, 4 and so
 * on up to a minute. Each writes to .state/<deployment>/logs/<name>.log.
 */
export async function runAll() {
  const d = loadDeployment();
  const ours = new Map<string, string>();
  for (const name of keyNames()) ours.set((await loadActor(name)).evm, name);
  const base = basePort();
  const services: Service[] = [];
  const first = ours.get(d.sequencer.toLowerCase());
  if (first) services.push({ name: first, args: ["sequencer", first], started: 0, failures: 0 });
  d.watchers.forEach((w, i) => {
    const name = ours.get(w.toLowerCase());
    if (name) services.push({ name, args: ["watchtower", name, String(base + 1 + i), "--standby"], started: 0, failures: 0 });
  });
  for (const r of d.readers ?? []) {
    const name = ours.get(r.toLowerCase());
    if (name) services.push({ name, args: ["watchtower", name, String(readerPort(d, r))], started: 0, failures: 0 });
  }
  if (services.length === 0) throw new Error(`we hold no operator key of ${DEPLOYMENT}`);

  const logs = resolve(STATE_DIR, "logs");
  mkdirSync(logs, { recursive: true });
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  let stopping = false;

  const start = (s: Service) => {
    const out = createWriteStream(resolve(logs, `${s.name}.log`), { flags: "a" });
    const child = spawn(process.execPath, [...process.execArgv, cli, ...s.args], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    s.child = child;
    s.started = Date.now();
    log(`started ${s.args.join(" ")} (pid ${child.pid})`);
    child.on("exit", (code, signal) => {
      out.end();
      if (stopping) return;
      if (Date.now() - s.started > HEALTHY_MS) s.failures = 0;
      const delay = Math.min(MAX_DELAY_MS, 1000 * 2 ** s.failures);
      s.failures += 1;
      log(`${s.name} exited (${signal ?? `code ${code}`}); restarting in ${delay / 1000} s`);
      setTimeout(() => start(s), delay);
    });
  };

  const stop = () => {
    stopping = true;
    for (const s of services) s.child?.kill("SIGTERM");
    log("stopped every service");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  log(`${DEPLOYMENT}: ${services.map((s) => s.name).join(", ")}`);
  // A few seconds apart, so their first replays of the chain do not reach the RPC all at once.
  services.forEach((s, i) => setTimeout(() => start(s), i * START_GAP_MS));
}
