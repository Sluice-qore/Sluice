import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address, Hex } from "@exitgov/core";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const KEYS_DIR = resolve(ROOT, ".keys");

/**
 * Which deployment the commands act on: a file in deployments/. "diana-v7" is the main version 7
 * deployment; "diana-v7-drill" and "diana-v7-alone" are its short-fused twins, for colluding
 * operators and for a sequencer lying alone; "diana-v6" and "diana-v6-drill" are version 6, and so
 * on back to "diana", version 1.
 */
export const DEPLOYMENT = process.env.DEPLOYMENT ?? "diana-v7";
export const STATE_DIR = resolve(ROOT, ".state", DEPLOYMENT);

export interface Network {
  chainId: string;
  evmChainId: number;
  rest: string;
  rpc: string;
  evmRpc: string;
  explorer: string;
}

export const diana: Network = {
  chainId: "qorechain-diana",
  evmChainId: 9800,
  rest: process.env.QORE_REST ?? "https://api-testnet.qore.host",
  rpc: process.env.QORE_RPC ?? "https://rpc-testnet.qore.host",
  evmRpc: process.env.QORE_EVM_RPC ?? "https://evm-testnet.qore.host",
  explorer: "https://explore.qore.network",
};

/** Written by `exitgov deploy`; read by every other command. */
export interface Deployment {
  network: string;
  version: number;
  rollup: Address;
  adjudicator: Address;
  deployTx: string;
  deployBlock: number;
  sequencer: Address;
  watchers: Address[];
  auditor: Address;
  /** Version 3: the promise court the governor created. */
  promiseCourt?: Address;
  /**
   * Version 3: the ML-KEM-1024 keys deposits and, from version 4, batches are sealed to (the first
   * sequencer's, the watchers' and the auditor's), copied from the registry at deployment so the
   * page can seal without QoreChain's REST API, which browsers cannot call.
   */
  kemKeys?: Hex[];
  /** Version 5: the operators contract the governor created, and the readers. */
  operators?: Address;
  readers?: Address[];
  /** Version 6: the hatch, deployed just before the governor and naming it. */
  hatch?: Address;
}

/** Where each deployment's services listen by default; main and drill must not share ports. */
const BASE_PORTS: Record<string, number> = { "diana-v7": 8787, "diana-v7-drill": 8797, "diana-v7-alone": 8807, "diana-v6": 8787, "diana-v6-drill": 8797 };
export const basePort = () => BASE_PORTS[DEPLOYMENT] ?? 8787;

/** Where the service on port p answers: on localhost, or at `${SERVICES}/p` when they are hosted. */
export const serviceUrl = (p: number) => (process.env.SERVICES ? `${process.env.SERVICES}/${p}` : `http://localhost:${p}`);

/**
 * Each operator's sequencer API: the first sequencer's on the base port, each watcher's three and
 * four above it (its watchtower is one and two above). OPERATOR_APIS=<address>=<url>,... overrides.
 */
export function operatorApis(d: Deployment): Map<string, string> {
  const given = (process.env.OPERATOR_APIS ?? "").split(",").filter(Boolean);
  if (given.length > 0) return new Map(given.map((x) => x.split("=") as [string, string]).map(([a, u]) => [a.toLowerCase(), u]));
  const base = basePort();
  return new Map([
    [d.sequencer.toLowerCase(), serviceUrl(base)],
    ...d.watchers.map((w, i): [string, string] => [w.toLowerCase(), serviceUrl(base + 3 + i)]),
  ]);
}

/** The operators in a fixed order: the first sequencer, then the watchers as the deployment lists them. */
export const operators = (d: Deployment): Address[] => [d.sequencer, ...d.watchers].map((a) => a.toLowerCase() as Address);

/** Each reader's watchtower port: five and six above the base, after the watchers' and the standbys'. */
export const readerPort = (d: Deployment, reader: Address) => basePort() + 5 + (d.readers ?? []).map((r) => r.toLowerCase()).indexOf(reader.toLowerCase());

export const deploymentFile = (name = DEPLOYMENT) => resolve(ROOT, "deployments", `${name}.json`);

/**
 * The rollups and promise courts of every version 2 and 3 deployment. An account has one EVM
 * window, and opening one replaces the last, so services sharing an account across deployments
 * open it for all of them instead of replacing each other's.
 */
export function windowTargets(): Address[] {
  const dir = resolve(ROOT, "deployments");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(resolve(dir, f), "utf8")) as Deployment)
    // Older versions are stopped or wound down from their own tags, with their own windows; a
    // window lists at most 16 targets, and three version 7 deployments need 12.
    .filter((d) => d.version >= 7)
    .flatMap((d) => [d.rollup, d.promiseCourt, d.operators, d.hatch].filter((a): a is Address => a !== undefined))
    .sort();
}

export function loadDeployment(): Deployment {
  const file = deploymentFile();
  if (!existsSync(file)) throw new Error(`no deployment named ${DEPLOYMENT}: run "exitgov deploy" first`);
  return JSON.parse(readFileSync(file, "utf8"));
}
