// Read-only: simulates the ExitGovernor creation with eth_call. The adjudicator slot points at an
// existing contract (QoreRollup's) because the constructor only checks that it has code.
import { encodeDeployData } from "viem";
import { exitGovernorAbi } from "@exitgov/core";
import { exitGovernorBytecode } from "../src/artifact.js";
import { publicClient } from "../src/chain.js";
import { diana } from "../src/config.js";
import { loadActor } from "../src/keys.js";

const WEI = 10n ** 18n;
const [seq, w1, w2] = await Promise.all(["sequencer", "watcher-1", "watcher-2"].map(loadActor));
const config = {
  chainId: diana.chainId, sequencer: seq!.evm, watchers: [w1!.evm, w2!.evm].sort(), adjudicator: "0xb54a8bd2dfffa9f3b8a23c3b4e663fe31667d708", resumeQuorum: 2,
  challengePeriod: 3600n, revealWindow: 1800n, freezeDuration: 21600n, burstBps: 200, refillBpsPerHour: 2000,
  minBond: 5n * WEI, minDeposit: WEI, maxTxsPerBatch: 16,
};
const data = encodeDeployData({ abi: exitGovernorAbi, bytecode: exitGovernorBytecode, args: [config as never] });
for (const gas of [5_000_000n]) {
  try {
    const r = await publicClient.call({ account: seq!.evm, data, value: 5n * WEI, gas });
    const est = await publicClient.estimateGas({ account: seq!.evm, data, value: 5n * WEI });
    console.log(`creation ok, runtime ${((r.data?.length ?? 2) - 2) / 2} bytes, estimateGas ${est}`);
  } catch (e) {
    console.log(`gas ${gas}: ${(e as { details?: string }).details ?? (e as Error).message.split("\n")[0]}`);
  }
}
