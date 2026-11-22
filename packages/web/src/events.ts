import { parseEventLogs } from "viem";
import type { Log } from "viem";
import { exitGovernorAbi, getLogsChunked, hatchAbi, operatorsAbi, promiseCourtAbi } from "@exitgov/core";
import { client, config } from "./config.js";

const parseGovernor = (logs: Log[]) => parseEventLogs({ abi: exitGovernorAbi, logs });
const parseCourt = (logs: Log[]) => parseEventLogs({ abi: promiseCourtAbi, logs });
const parseOperators = (logs: Log[]) => parseEventLogs({ abi: operatorsAbi, logs });
const parseHatch = (logs: Log[]) => parseEventLogs({ abi: hatchAbi, logs });
export type ContractEvent =
  | ReturnType<typeof parseGovernor>[number]
  | ReturnType<typeof parseCourt>[number]
  | ReturnType<typeof parseOperators>[number]
  | ReturnType<typeof parseHatch>[number];

// QoreChain blocks are final once committed, so the events already read never change.
const seen: ContractEvent[] = [];
let scanned = config.deployBlock - 1n;
let syncing: Promise<ContractEvent[]> | null = null;
const times = new Map<bigint, number>();

/** Every event the governor, its promise court, its operators contract and its hatch have emitted, oldest first. Each call reads only the blocks since the last. */
export function syncEvents(): Promise<ContractEvent[]> {
  syncing ??= (async () => {
    try {
      const head = await client.getBlockNumber();
      if (head > scanned) {
        const [g, c, o, h] = await Promise.all([
          getLogsChunked(client, config.rollup, scanned + 1n, head),
          getLogsChunked(client, config.promiseCourt, scanned + 1n, head),
          getLogsChunked(client, config.operatorsContract, scanned + 1n, head),
          getLogsChunked(client, config.hatch, scanned + 1n, head),
        ]);
        const fresh: ContractEvent[] = [...parseGovernor(g), ...parseCourt(c), ...parseOperators(o), ...parseHatch(h)];
        fresh.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
        seen.push(...fresh);
        scanned = head;
      }
      return seen;
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

export async function blockTime(n: bigint): Promise<number> {
  let t = times.get(n);
  if (t === undefined) {
    t = Number((await client.getBlock({ blockNumber: n })).timestamp);
    times.set(n, t);
  }
  return t;
}
