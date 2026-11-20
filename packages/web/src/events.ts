import { parseEventLogs } from "viem";
import type { Log } from "viem";
import { exitGovernorAbi, getLogsChunked } from "@exitgov/core";
import { client, config } from "./config.js";

const parse = (logs: Log[]) => parseEventLogs({ abi: exitGovernorAbi, logs });
export type ContractEvent = ReturnType<typeof parse>[number];

// QoreChain blocks are final once committed, so the events already read never change.
const seen: ContractEvent[] = [];
let scanned = config.deployBlock - 1n;
let syncing: Promise<ContractEvent[]> | null = null;
const times = new Map<bigint, number>();

/** Every event the contract has emitted, oldest first. Each call reads only the blocks since the last. */
export function syncEvents(): Promise<ContractEvent[]> {
  syncing ??= (async () => {
    try {
      const head = await client.getBlockNumber();
      if (head > scanned) {
        seen.push(...parse(await getLogsChunked(client, config.rollup, scanned + 1n, head)));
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
