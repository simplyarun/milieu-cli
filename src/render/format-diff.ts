import { linkedRegistry } from "../utils/package-registry.js";
import { BRIDGE_NAMES } from "../core/types.js";
import type { AuthSummary, DiffFinding, FindingEvidence, ReportDiff, RouteSummary } from "../core/diff.js";
import { CHECK_EXPLANATIONS } from "../core/explanations.js";
import { terminalText } from "./terminal-text.js";

// Leave room for other output in a 1 MiB GitHub step summary.
const MARKDOWN_BYTES = 256 * 1024;

const MARKDOWN_FENCE = String.fromCharCode(96).repeat(3);
const PRIORITY = ["regression", "inconclusive", "improvement", "inventory"] as const;

function publicHttpUrl(url: URL | null): url is URL {
  return url !== null && (url.protocol === "https:" || url.protocol === "http:") &&
    /^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/i.test(url.hostname) && !url.username && !url.password && !url.search && !url.hash;
}

function publicOrigin(raw: string): string {
  if (raw.length > 320) return "withheld";
  const url = URL.parse(raw);
  return publicHttpUrl(url) && raw === url.origin ? url.origin : "withheld";
}

/** Publish only canonical HTTP resources with an ordinary literal path. Omit ambiguous identities in full. */
function publicTarget(raw: string | undefined, packageLink = false): string | undefined {
  if (!raw || raw.length > 512) return;
  const local = raw.startsWith("/") && !raw.startsWith("//");
  const url = URL.parse(raw, local ? "https://example.invalid" : undefined);
  if (!publicHttpUrl(url) || !/^\/[A-Za-z0-9._~@/-]*$/.test(url.pathname)) return;
  if (packageLink && (local || !linkedRegistry(url))) return;
  if (raw === (local ? url.pathname : url.origin + url.pathname)) return raw;
}

interface FindingDescription { summary: string[]; target?: string; verify: string }

function statusDescription(finding: DiffFinding, evidence: Extract<FindingEvidence, {kind: "status"}>): FindingDescription {
  const summary = [(evidence.before ?? "unreported") + " → " + (evidence.after ?? "unreported")];
  if (finding.checkId === "context_rate_limit_headers") {
    if (finding.kind === "inconclusive") summary.push("Comparable rate-limit evidence was not established.");
    return { summary, target: getTarget(finding), verify: "Compare the declared GET operation, final responder, HTTP status and rate-limit headers." };
  }
  const target = finding.checkId === "standards_a2a_agent_card" || finding.checkId === "context_agents_json" ?
    publicTarget(finding.target) : undefined;
  return { summary, target, verify: "Repeat both scans with the same settings and compare this check in the local reports." };
}

function getTarget(finding: DiffFinding): string | undefined {
  return finding.target?.startsWith("GET ") ? publicTarget(finding.target.slice(4)) : undefined;
}

function authState(state: AuthSummary): string {
  const parts = [state.httpStatus === undefined ? "HTTP status unknown" : "HTTP " + state.httpStatus];
  if (state.challenged) parts.push(state.guidance === undefined ? "guidance unverified" : state.guidance.join(", ") || "no guidance signals");
  return parts.join(" · ");
}

function routeState(state: RouteSummary): string {
  return state === null ? "unverified" : String(state.count) + (state.complete ? "" : " (coverage incomplete)");
}

function coverageState(state: string, rawTarget?: string): string {
  const resource = publicTarget(rawTarget);
  return resource ? state + " (" + resource + ")" : state;
}

function describeFinding(finding: DiffFinding, evidence: FindingEvidence): FindingDescription {
  switch (evidence.kind) {
    case "status": return statusDescription(finding, evidence);
    case "coverage": {
      const subject = { bridge: "Bridge", docs: "Documentation", linked: "Homepage link", fetched: "Docs-path response",
        package: "Package link" }[evidence.source];
      return {
        summary: [subject + " coverage: " + coverageState(evidence.before, evidence.beforeTarget) + " → " +
          coverageState(evidence.after, evidence.afterTarget)],
        verify: finding.bridgeId === 4 ? "Confirm both scans parsed the same OpenAPI document." :
          "Compare source availability in the local reports before interpreting the change.",
      };
    }
    case "auth": return { summary: [authState(evidence.before) + " → " + authState(evidence.after)], target: getTarget(finding),
      verify: "Compare the unauthenticated responses for the same GET operation." };
    case "routes": return {
      summary: ["Published routes to the OpenAPI contract: " + routeState(evidence.before) + " → " + routeState(evidence.after)],
      target: publicTarget(evidence.contract),
      verify: "Look for a link to the contract in the homepage, linked developer docs and observed API catalog.",
    };
    case "link": {
      const subject = { linked: "Homepage documentation link", fetched: "Docs-path response", package: "Package registry link" }[evidence.channel];
      const absent = finding.kind === "inconclusive" ? "unverified" : "not observed";
      return { summary: [subject + ": " + (evidence.before ? "observed" : absent) + " → " + (evidence.after ? "observed" : absent)],
        target: publicTarget(finding.target, evidence.channel === "package"),
        verify: {
          linked: "Compare the homepage links to developer documentation.",
          fetched: "Compare the final HTTP responses and the verified documentation inventory in both local reports.",
          package: "Compare the package links in both homepages and fetched developer docs.",
        }[evidence.channel],
      };
    }
  }
}

function findingRow(finding: DiffFinding): string {
  // Only the scanner's known check IDs identify a check in a shared summary.
  const known = finding.checkId !== null && Object.hasOwn(CHECK_EXPLANATIONS, finding.checkId);
  const label = known ? finding.checkId : finding.checkId === null ? "Bridge coverage" : "Unrecognized check";
  const lines = ["Bridge " + finding.bridgeId + " · " + BRIDGE_NAMES[finding.bridgeId - 1] + " · " + finding.kind, String(label)];
  const description = finding.evidence && (known || finding.checkId === null) ? describeFinding(finding, finding.evidence) :
    { summary: [], verify: "Inspect this bridge in both local scan reports." };
  lines.push(...description.summary);
  if (description.target) lines.push("Target     " + description.target);
  lines.push("Verify     " + description.verify);
  return lines.join("\n");
}

function settingsLines(diff: ReportDiff): string[] {
  if (!diff.settingsChanges?.length) return [];
  const labels = { timeoutMs: "Request timeout (ms)", maxConcurrency: "Maximum concurrency", maxRequests: "Request cap",
    deadlineMs: "Overall deadline (ms)", registryLookup: "APIs.guru lookup" };
  return ["Scanner configuration (base → candidate)", ...diff.settingsChanges.map(({setting, before, after}) =>
    "  " + labels[setting] + ": " + (before ?? "unrecorded") + " → " + (after ?? "unrecorded"))];
}

function markdownSummary(diff: ReportDiff): string {
  const version = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-(?:rc|alpha|beta|next)\.\d{1,8})?$/.test(diff.version) ? diff.version : "unverified";
  const lines = ["## Milieu release comparison", "", MARKDOWN_FENCE + "text", "Base       " + publicOrigin(diff.baseOrigin),
    "Candidate  " + publicOrigin(diff.headOrigin), "Scanner    " + version];
  lines.push(...settingsLines(diff));
  if (diff.baseIncomplete || diff.headIncomplete) {
    const which = [diff.baseIncomplete && "base", diff.headIncomplete && "candidate"].filter(Boolean).join(" and ");
    lines.push("Request budget exhausted in " + which + ". Coverage is incomplete.");
  }
  if (!diff.findings.length) lines.push("No differences in comparable observations.");
  // Reserve the omission notice, closing fence and CLI newline. Select regressions before inventory
  // and preserve the five-bridge order in the displayed rows.
  let remaining = MARKDOWN_BYTES - Buffer.byteLength(lines.join("\n")) - 128;
  const selected = new Map<number, string>();
  for (const kind of PRIORITY) {
    for (let index = 0; index < diff.findings.length; index++) {
      const finding = diff.findings[index];
      if (finding.kind !== kind) continue;
      const row = findingRow(finding);
      const cost = Buffer.byteLength(row) + 2;
      // Keep a prefix of each priority class, preserving its original row order.
      if (cost > remaining) break;
      selected.set(index, row);
      remaining -= cost;
    }
  }
  for (const index of [...selected.keys()].sort((a, b) => a - b)) lines.push("", selected.get(index)!);
  const omitted = diff.findings.length - selected.size;
  if (omitted) lines.push("", omitted + " additional findings omitted. Use the local diff for the full comparison.");
  lines.push(MARKDOWN_FENCE);
  return lines.join("\n");
}

export function formatReportDiff(diff: ReportDiff, markdown = false): string {
  if (markdown) return markdownSummary(diff);
  const lines = [
    "Base       " + terminalText(diff.baseOrigin),
    "Candidate  " + terminalText(diff.headOrigin),
    "Scanner    " + terminalText(diff.version),
  ];
  lines.push(...settingsLines(diff));
  if (diff.baseIncomplete || diff.headIncomplete) {
    const reports = [diff.baseIncomplete && "base", diff.headIncomplete && "candidate"].filter(Boolean);
    lines.push("Request budget exhausted in " + reports.join(" and ") + ". Coverage is incomplete.");
  }
  for (const finding of diff.findings) {
    lines.push("", "Bridge " + finding.bridgeId + " · " + finding.bridgeName + " · " + finding.kind,
      terminalText(finding.label) + (finding.target ? " (" + terminalText(finding.target) + ")" : ""),
      "Base       " + terminalText(finding.before),
      "Candidate  " + terminalText(finding.after),
      "Verify     " + terminalText(finding.verification));
  }
  if (!diff.findings.length) lines.push("", "No differences in comparable observations.");
  return lines.join("\n");
}
