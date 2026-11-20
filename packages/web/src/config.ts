import { createPublicClient, defineChain, getContract, http } from "viem";
import { exitGovernorAbi } from "@exitgov/core";
import type { Address } from "@exitgov/core";
import deployment from "../../../deployments/diana.json";

const params = new URLSearchParams(location.search);

export const config = {
  chainId: "qorechain-diana",
  evmRpc: "https://evm-testnet.qore.host",
  rollup: deployment.rollup as Address,
  deployBlock: BigInt(deployment.deployBlock),
  sequencer: deployment.sequencer.toLowerCase() as Address,
  watchers: deployment.watchers.map((w) => w.toLowerCase() as Address),
  auditor: deployment.auditor.toLowerCase() as Address,
  // The services are ours; a page served elsewhere can point at them with ?sequencer=…&watchtowers=…
  sequencerApi: params.get("sequencer") ?? import.meta.env.VITE_SEQUENCER ?? "http://localhost:8787",
  watchtowerApis: (params.get("watchtowers") ?? import.meta.env.VITE_WATCHTOWERS ?? "http://localhost:8788,http://localhost:8789")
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

/** Calls one of our services. One that cannot be reached throws fetch's TypeError; one that refuses throws its reason. */
export async function api<T>(base: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(out.error ?? `${base}${path} answered ${res.status}`);
  return out;
}
