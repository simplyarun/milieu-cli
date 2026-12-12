// Replay the same labeled HTTP observations through a built or installed scanner.
// node scripts/calibration/run.ts /path/to/package-root > measurements.json
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Check, ScanResult } from "../../src/core/types.js";
import { cases, defaults, origin, reviewed, sources, type Capability, type Label, type Reply } from "./corpus.ts";

const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("Supply the built package root containing dist/index.js");
let routes: Record<string, Reply> = {};
let requests: string[] = [];
Object.assign(dns, {
  async lookup(_hostname: string, options?: { all?: boolean } | number) {
    const address = { address: "93.184.216.34", family: 4 };
    return typeof options === "object" && options.all ? [address] : address;
  },
});
// Stub the scanner's transport at its socket boundary, before importing the selected package.
globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  requests.push((options?.method ?? "GET") + " " + url.href);
  const reply = url.origin === origin ? routes[url.pathname] : undefined;
  if (reply === "timeout") throw new DOMException("Synthetic deadline", "TimeoutError");
  if (!reply) return new Response(null, { status: 404 });
  return new Response(options?.method === "HEAD" ? null : reply.body ?? null, {
    status: reply.status, headers: reply.headers,
  });
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "undici") return next(specifier, context);
    return { url: "data:text/javascript," + encodeURIComponent(
      "export const fetch = globalThis.fetch; export class Agent { async destroy() {} }"
    ), shortCircuit: true };
  },
});
const { scan } = await import(pathToFileURL(resolve(packageRoot, "dist/index.js")).href);

function prediction(capability: Capability, check: Check): Label {
  const data = check.data ?? {};
  if (capability === "mcp-declaration") {
    if (check.status === "error" || data.probeState === "unmeasured") return "unknown";
    return (Object.hasOwn(data, "declaration") ? data.declaration === true : check.status === "pass") ? "positive" : "negative";
  }
  if (capability === "developer-docs") {
    const inventory = data.verifiedUrls ?? data.fetchedUrls;
    if (Array.isArray(inventory) && inventory.length) return "positive";
    if (check.status === "error" || data.fetchesComplete === false) return "unknown";
    return "negative";
  }
  // RC4 did not inspect OAuth resource or authorization server metadata.
  if (!Object.hasOwn(data, "measurement")) return "unknown";
  const oauth = data.oauth as { verification?: string; registrationEndpoint?: string } | undefined;
  if (oauth?.verification === "verified") return oauth.registrationEndpoint ? "positive" : "negative";
  if (oauth?.verification === "invalid_binding" || !oauth && data.measurement === "challenged") return "negative";
  return "unknown";
}

interface Measurement {
  id: string; capability: Capability; expected: Label; observed: Label;
  version: string; score: number; grade: string; bridge: string;
  bridgeScore: number | null; bridgeGrade: string | null; check: Check;
  metadataRequests?: string[];
}
const results: Measurement[] = [];
for (const fixture of cases) {
  routes = { ...defaults, ...fixture.routes };
  requests = [];
  const report: ScanResult = await scan(origin, { silent: true });
  assert(report.ok, fixture.id + " scan failed");
  assert(report.overallScore !== null && report.overallScoreLabel !== null, fixture.id + " scan was unscored");
  const owner = report.bridges.find(b => b.checks.some(c => c.id === sources[fixture.capability].check));
  const check = owner?.checks.find(c => c.id === sources[fixture.capability].check);
  assert(owner && check, "Missing check " + sources[fixture.capability].check);
  const observed = prediction(fixture.capability, check);
  const metadataRequests = requests.filter(req => req.includes("/.well-known/oauth-") || req.includes("identity.example") ||
    ["/register","/token","/device"].some(path => req.endsWith(path)));
  assert(!metadataRequests.some(req => req.includes("identity.example") || ["/register","/token","/device"].some(path => req.endsWith(path))),
    "Calibration attempted an out-of-scope or operational endpoint");
  results.push({ id: fixture.id, capability: fixture.capability, expected: fixture.label, observed,
    version: report.version, score: report.overallScore, grade: report.overallScoreLabel,
    bridge: owner.name, bridgeScore: owner.score, bridgeGrade: owner.scoreLabel,
    check, ...(fixture.capability === "oauth-registration" && { metadataRequests }) });
}
const totals = Object.fromEntries(Object.keys(sources).map(capability => {
  const rows = results.filter(row => row.capability === capability);
  const labels: Label[] = ["positive","negative","unknown"];
  const matrix = Object.fromEntries(labels.map(label => [label, Object.fromEntries(labels.map(observed =>
    [observed, rows.filter(row => row.expected === label && row.observed === observed).length]))]));
  return [capability, { denominator: rows.length, matrix }];
}));
process.stdout.write(JSON.stringify({ reviewed, sources, results, totals }, null, 2) + "\n");
