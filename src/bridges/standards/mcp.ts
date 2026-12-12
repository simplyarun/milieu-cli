import { parseReference, sameSiteOrigin } from "../../utils/url.js";
import { OVERSIZED, readJson, spelledWord } from "../../utils/bounded-json.js";
import { isRecord as record } from "../../utils/record.js";
import type { Check, HttpResponse } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface McpResult {
  check: Check;
  /** Whether the probe returned a recognized MCP declaration */
  detected: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Contextually anchored patterns for MCP detection in page content.
 *
 * Only patterns that are unambiguous in an AI/protocol context are included.
 * Bare "MCP + noun" patterns (e.g., "MCP server") are excluded to avoid
 * false positives with other uses of the acronym.
 */
const MCP_CONTENT_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /Model Context Protocol/i, label: "Model Context Protocol" },
  { pattern: /@modelcontextprotocol/i, label: "@modelcontextprotocol" },
  { pattern: /mcp-server-/i, label: "mcp-server-" },
  { pattern: /modelcontextprotocol\.io/i, label: "modelcontextprotocol.io" },
  { pattern: /\.well-known\/mcp\.json/i, label: ".well-known/mcp.json" },
  { pattern: /npx\s+@modelcontextprotocol\//i, label: "npx @modelcontextprotocol/" },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Scan a body string for MCP content signals. Returns matched pattern labels. */
function scanForMcpSignals(body: string): string[] {
  const matched: string[] = [];
  for (const { pattern, label } of MCP_CONTENT_PATTERNS) {
    if (pattern.test(body)) {
      matched.push(label);
    }
  }
  return matched;
}

type Fields = Record<string, unknown>;
export const MCP_PATH = "/.well-known/mcp.json";
function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}
function validServer(value: unknown): boolean {
  if (!record(value)) return false;
  if (text(value.command)) return (value.type === undefined || value.type === "stdio") &&
    (value.args === undefined || (Array.isArray(value.args) && value.args.every(text)));
  if (value.type !== undefined && !["http", "sse", "streamable-http"].includes(String(value.type))) return false;
  const url = text(value.url) ? parseReference(value.url) : null;
  return !!url && ["https:", "http:"].includes(url.protocol);
}
/** Every declaration readDeclaration accepts names one of these keys, so a body naming none is not parsed. */
const DECLARATION_KEY = new RegExp(["serverInfo", "mcpServers", "tools", "resources", "prompts"].map(key => spelledWord(key)).join("|"));
function readDeclaration(body: string) {
  // A catch-all site serves its ordinary page here, and one parse of a dense body can exhaust the bridge's heap.
  if (!DECLARATION_KEY.test(body)) return;
  let value: unknown;
  try { value = readJson(body); } catch { return; }
  if (value === OVERSIZED) return value;
  if (!record(value)) return;
  const transports = Array.isArray(value.transport) ? value.transport : [value.transport];
  const serverCard = record(value.serverInfo) && text(value.serverInfo.name) &&
    transports.some(transport => record(transport) && text(transport.type) && validServer(transport));
  const servers = record(value.mcpServers) && Object.entries(value.mcpServers).some(([name, config]) => text(name) && validServer(config));
  const tools = Array.isArray(value.tools) ? value.tools.filter((tool): tool is Fields & { name: string } =>
    record(tool) && text(tool.name) && record(tool.inputSchema) && tool.inputSchema.type === "object") : [];
  const resources = Array.isArray(value.resources) && value.resources.some(resource =>
    record(resource) && text(resource.name) && text(resource.uri) && parseReference(resource.uri) !== null);
  const prompts = Array.isArray(value.prompts) && value.prompts.some(prompt => record(prompt) && text(prompt.name));
  if (!(serverCard || servers || tools.length || resources || prompts)) return;
  // Classify explicitly named actions conservatively. A transport or generic tool has no proven purpose.
  const names = tools.map(tool => tool.name.toLowerCase().replace(/[.\s-]+/g, "_"));
  return {
    kind: serverCard ? "server card" : servers ? "server configuration" : "primitives",
    docsSearch: names.some(name => /^(?:search_(?:docs|documentation)|(?:docs|documentation)_search)$/.test(name)),
    productActions: names.some(name => /^(?:create|update|delete|list|get|read|submit|cancel)_[a-z0-9_]+$/.test(name) &&
      !/(?:^|_)(?:docs|documentation)(?:_|$)/.test(name)),
  };
}

function classifyProbe(result: HttpResponse, requestedUrl: string) {
  const statusCode = result.ok ? result.status : result.response?.status ?? result.error.statusCode;
  const destination = URL.parse(result.ok ? result.url : result.error.url);
  const finalUrl = destination && ["https:", "http:"].includes(destination.protocol)
    ? destination.origin + destination.pathname : undefined;
  const requested = new URL(requestedUrl);
  const attributable = !!destination && sameSiteOrigin(destination, requested) && !destination.username && !destination.password;
  const complete = attributable && result.ok && result.status >= 200 && result.status < 300 && result.status !== 206 &&
    !result.bodyIncomplete && result.headers["content-range"] === undefined;
  const read = complete ? readDeclaration(result.body) : undefined;
  // A body too large to parse may be a declaration.
  const declaration = read === OVERSIZED ? undefined : read;
  const absent = attributable && destination.pathname === requested.pathname && !destination.search && !result.ok && result.error.kind === "http_error" && (statusCode === 404 || statusCode === 410);
  const probeState: "declared" | "unrecognized" | "absent" | "unmeasured" = declaration ? "declared" : complete && read !== OVERSIZED ? "unrecognized" : absent ? "absent" : "unmeasured";
  const reason = read === OVERSIZED ? "response too large to inspect" : !attributable ? "response outside the scanned origin" : result.ok ? "incomplete response" : result.error.kind;
  return { statusCode, finalUrl, declaration, probeState, reason };
}

/** The scored observation is a declaration at the checked path. No protocol session is initiated. */
export async function checkMcpEndpoint(
  baseUrl: string, timeout?: number, pageBody?: string, llmsTxtBody?: string, endpointResponse?: HttpResponse,
): Promise<McpResult> {
  const requestedUrl = new URL(MCP_PATH, baseUrl).href;
  const result = endpointResponse ?? await httpGet(requestedUrl, { timeout, headers: { Accept: "application/json" } });
  const references = [
    { source: "homepage", signals: scanForMcpSignals(pageBody ?? "") },
    { source: "llms.txt", signals: scanForMcpSignals(llmsTxtBody ?? "") },
  ].filter(reference => reference.signals.length);
  const { statusCode, finalUrl, declaration, probeState, reason } = classifyProbe(result, requestedUrl);
  const details = {
    declared: "MCP declaration advertised (" + declaration?.kind + ")",
    unrecognized: "No recognized MCP declaration at /.well-known/mcp.json",
    absent: "Declaration probe returned HTTP " + statusCode + " at " + finalUrl,
    unmeasured: "MCP declaration probe unmeasured (" + reason + ")",
  };
  const detail = details[probeState] + (references.length ? ". MCP text reference in " + references.map(r => r.source).join(", ") : "");
  return {
    detected: !!declaration,
    check: { id: "mcp_endpoint", label: "MCP Endpoint", status: declaration ? "pass" : probeState === "unmeasured" ? "error" : "fail", detail,
      data: { requestedUrl, finalUrl, statusCode, probeState, declaration: !!declaration, references, connectionVerified: false,
        ...(declaration && { declarationKind: declaration.kind }),
        capabilities: { productActions: declaration?.productActions ?? false, docsSearch: declaration?.docsSearch ?? false },
        ...(!result.ok && { errorKind: result.error.kind }) } },
  };
}
