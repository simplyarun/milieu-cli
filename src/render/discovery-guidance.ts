import { isRecord } from "../utils/record.js";
import { terminalText } from "./terminal-text.js";
import type { Check } from "../core/types.js";

/** Additional observations and operator actions for the verbose discovery report. */
export function discoveryGuidance(check: Check): string[] {
  const data = check.data;
  if (!data) return [];
  if (check.id === "mcp_endpoint" && typeof data.probeState === "string") {
    const lines: string[] = [];
    if (data.declaration) {
      if (isRecord(data.capabilities) && data.capabilities.productActions) lines.push("The declaration advertises product actions.");
      if (isRecord(data.capabilities) && data.capabilities.docsSearch) lines.push("The declaration advertises documentation search.");
      lines.push("Verify the advertised transport using an MCP client. This scan did not initialize a connection.");
    } else if (data.probeState === "unmeasured") {
      lines.push("Repeat the declaration check with a complete response and sufficient request budget.");
    } else {
      lines.push("Publish a populated MCP declaration at /.well-known/mcp.json and document the transport or supported tools.");
    }
    return lines.map(terminalText);
  }
  if (check.id !== "developer_docs" || !Array.isArray(data.observations)) return [];
  const lines: string[] = [];
  for (const item of data.observations) {
    if (!isRecord(item) || typeof item.requestedUrl !== "string" || typeof item.state !== "string" || item.state === "absent") continue;
    const destination = typeof item.finalUrl === "string" && item.finalUrl !== item.requestedUrl ? " → " + item.finalUrl : "";
    const action: Record<string, string> = {
      "homepage-fallback": "Update the docs route to serve its own documentation page.",
      "login-interstitial": "Link to public integration instructions or document the required sign-in.",
      incomplete: "Repeat this fetch and inspect the complete response.",
      unverified: "Inspect the returned page and publish a clearly identified developer guide.",
    };
    lines.push(item.requestedUrl + destination + " (" + item.state + ")." + (Object.hasOwn(action, item.state) ? " " + action[String(item.state)] : ""));
  }
  if (!lines.length) lines.push("Check the published docs link and serve developer documentation at its destination.");
  if (isRecord(data.supplementary)) {
    for (const key of ["index", "markdown"] as const) {
      const item = data.supplementary[key];
      if (!isRecord(item) || typeof item.url !== "string" || typeof item.source !== "string" || typeof item.state !== "string") continue;
      const label = key === "index" ? "Docs llms.txt" : "Docs Markdown";
      const action = item.state === "verified" ? "" : key === "index"
        ? " Link a readable llms.txt with a heading and guide links." : " Serve the alternate as text/markdown.";
      lines.push(label + " " + item.url + " (" + item.source + ", " + item.state + ")." + action);
    }
  }
  if (Array.isArray(data.externalOrigins)) {
    for (const origin of data.externalOrigins) {
      if (typeof origin !== "string") continue;
      const safeOrigin = /^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i.test(origin) && URL.parse(origin)?.origin === origin;
      lines.push(safeOrigin ? "Inspect the published external docs origin with milieu scan " + (origin.includes("[") ? '"' + origin + '"' : origin)
        : "Published external docs origin: " + origin);
    }
    const omitted = typeof data.externalOriginsTotal === "number" ? data.externalOriginsTotal - data.externalOrigins.length : 0;
    if (omitted > 0) lines.push(omitted + " more published external docs " + (omitted === 1 ? "origin" : "origins") + " not listed.");
  }
  return lines.map(terminalText);
}
