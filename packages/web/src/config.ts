import { createPublicClient, defineChain, getContract, http } from "viem";
import { exitGovernorAbi, hatchAbi, operatorsAbi, promiseCourtAbi } from "@exitgov/core";
import type { Address, Hex } from "@exitgov/core";

interface Deployment {
  version: number;
  rollup: string;
  deployBlock: number;
  sequencer: string;
  watchers: string[];
  readers: string[];
  promiseCourt: string;
  operators: string;
  hatch: string;
  kemKeys: Hex[];
}

const records = import.meta.glob<Deployment>("../../../deployments/diana-*.json", { eager: true, import: "default" });
const byName = Object.fromEntries(
  Object.entries(records)
    .filter(([, d]) => d.version === 7)
    .map(([path, d]) => [path.split("/").pop()!.replace(".json", ""), d]),
);

/**
 * Where each deployment's services run by default: the first sequencer on the base port, the
 * watchtowers one and two above it, and the watchers' standby sequencers three and four above.
 */
const ports: Record<string, number> = { "diana-v7": 8787, "diana-v7-drill": 8797, "diana-v7-alone": 8807 };

const params = new URLSearchParams(location.search);
export const deploymentName = params.get("deployment") ?? (byName["diana-v7"] ? "diana-v7" : "diana-v7-drill");
const deployment = byName[deploymentName];
if (!deployment) throw new Error(`no version 7 deployment named ${deploymentName}`);
const port = ports[deploymentName] ?? 8787;
const watchers = deployment.watchers.map((w) => w.toLowerCase() as Address);

/** Each operator's sequencer API; ?operators=<address>=<url>,... points a hosted page elsewhere. */
const operatorApis = new Map<string, string>(
  params.get("operators")
    ? params
        .get("operators")!
        .split(",")
        .map((x) => x.split("=") as [string, string])
        .map(([a, u]) => [a.toLowerCase(), u])
    : [[deployment.sequencer.toLowerCase(), `http://localhost:${port}`], ...watchers.map((w, i): [string, string] => [w, `http://localhost:${port + 3 + i}`])],
);

export const config = {
  chainId: "qorechain-diana",
  evmRpc: "https://evm-testnet.qore.host",
  deployments: Object.keys(byName),
  rollup: deployment.rollup as Address,
  promiseCourt: deployment.promiseCourt.toLowerCase() as Address,
  operatorsContract: deployment.operators.toLowerCase() as Address,
  hatch: deployment.hatch.toLowerCase() as Address,
  deployBlock: BigInt(deployment.deployBlock),
  /** The first sequencer; the active one is whichever operator the contract names now. */
  sequencer: deployment.sequencer.toLowerCase() as Address,
  watchers,
  operators: [deployment.sequencer.toLowerCase() as Address, ...watchers],
  readers: deployment.readers.map((r) => r.toLowerCase() as Address),
  /** The ML-KEM-1024 keys a deposit's opening is sealed to: every operator's and every reader's. */
  kemKeys: deployment.kemKeys,
  // The services are ours; a page served elsewhere can point at them with ?operators=…&watchtowers=…
  operatorApis,
  watchtowerApis: (params.get("watchtowers") ?? import.meta.env.VITE_WATCHTOWERS ?? [1, 2, 5, 6].map((k) => `http://localhost:${port + k}`).join(","))
    .split(",")
    .filter(Boolean),
};

export const chain = defineChain({
  id: 9800,
  name: "QoreChain diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [config.evmRpc] } },
});

export const client = createPublicClient({ chain, transport: http(config.evmRpc) });

export const rollup = getContract({ address: config.rollup, abi: exitGovernorAbi, client });
export const court = getContract({ address: config.promiseCourt, abi: promiseCourtAbi, client });
export const ops = getContract({ address: config.operatorsContract, abi: operatorsAbi, client });
export const hatch = getContract({ address: config.hatch, abi: hatchAbi, client });

/** The API of the operator the contract names as the sequencer now. */
export async function sequencerApi(): Promise<string> {
  const active = (await ops.read.sequencer()).toLowerCase();
  const url = config.operatorApis.get(active);
  if (!url) throw new Error(`this page knows no API for the active sequencer ${active}`);
  return url;
}

/** Calls one of our services. One that cannot be reached throws fetch's TypeError; one that refuses throws its reason. */
export async function api<T>(base: string, path: string, body?: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(out.error ?? `${base}${path} answered ${res.status}`);
  return out;
}
