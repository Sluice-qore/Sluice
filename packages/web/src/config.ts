import { createPublicClient, defineChain, getContract, http } from "viem";
import { exitGovernorAbi, promiseCourtAbi } from "@exitgov/core";
import type { Address, Hex } from "@exitgov/core";

interface Deployment {
  version: number;
  rollup: string;
  deployBlock: number;
  sequencer: string;
  watchers: string[];
  auditor: string;
  promiseCourt: string;
  kemKeys: Hex[];
}

const records = import.meta.glob<Deployment>("../../../deployments/diana-*.json", { eager: true, import: "default" });
const byName = Object.fromEntries(
  Object.entries(records)
    .filter(([, d]) => d.version === 3)
    .map(([path, d]) => [path.split("/").pop()!.replace(".json", ""), d]),
);

/** Where each deployment's services run by default: main on 8787 to 8789, the drill deployment on 8797 to 8799. */
const ports: Record<string, number> = { "diana-v3": 8787, "diana-v3-drill": 8797 };

const params = new URLSearchParams(location.search);
export const deploymentName = params.get("deployment") ?? (byName["diana-v3"] ? "diana-v3" : "diana-v3-drill");
const deployment = byName[deploymentName];
if (!deployment) throw new Error(`no version 3 deployment named ${deploymentName}`);
const port = ports[deploymentName] ?? 8787;

export const config = {
  chainId: "qorechain-diana",
  evmRpc: "https://evm-testnet.qore.host",
  deployments: Object.keys(byName),
  rollup: deployment.rollup as Address,
  promiseCourt: deployment.promiseCourt.toLowerCase() as Address,
  deployBlock: BigInt(deployment.deployBlock),
  sequencer: deployment.sequencer.toLowerCase() as Address,
  watchers: deployment.watchers.map((w) => w.toLowerCase() as Address),
  auditor: deployment.auditor.toLowerCase() as Address,
  /** The ML-KEM-1024 keys a deposit's opening is sealed to: the sequencer's, the watchers' and the auditor's. */
  kemKeys: deployment.kemKeys,
  // The services are ours; a page served elsewhere can point at them with ?sequencer=…&watchtowers=…
  sequencerApi: params.get("sequencer") ?? import.meta.env.VITE_SEQUENCER ?? `http://localhost:${port}`,
  watchtowerApis: (params.get("watchtowers") ?? import.meta.env.VITE_WATCHTOWERS ?? `http://localhost:${port + 1},http://localhost:${port + 2}`)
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
