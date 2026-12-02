import { runReachabilityBridge, runStandardsBridge, runSeparationBridge, runSchemaBridge, runContextBridge } from "../../../bridges/index.js";
import type { ScanContext, BridgeId } from "../../types.js";

// Exercise orchestration with the test's individual bridge doubles.
export function createBridgeRunner(ctx: ScanContext) {
  const runners = { 1: runReachabilityBridge, 2: runStandardsBridge, 3: runSeparationBridge, 4: runSchemaBridge, 5: runContextBridge };
  return (id: BridgeId) => runners[id](ctx);
}
