import type { CheckStatus } from "./types.js";

/** An explanation can be a plain string or status-dependent */
export type ExplanationEntry =
  | string
  | Partial<Record<CheckStatus | "default", string>>;

/** Static explanations for why each check matters for AI agent readiness */
const explanations: Record<string, ExplanationEntry> = {
  // Bridge 1: Reachability
  https_available: {
    pass: "The server answered over HTTPS.",
    fail: "The TLS handshake failed. Clients may be unable to establish a secure connection.",
    error: "Milieu could not verify HTTPS availability from this network.",
    default: "HTTPS protects communication between agents and the server.",
  },
  http_status: {
    pass: "Your product surface returns a clean 200 response — agents can reach your content without issues.",
    fail: "Agents can't reach your content. Non-200 responses block automated workflows entirely.",
    partial: "Agents may not receive all of your content: the response was a redirect, a partial body, or too large to inspect.",
    error: "Milieu could not measure the HTTP status of the requested page.",
  },
  robots_txt: {
    pass: "This origin publishes crawling instructions in robots.txt.",
    fail: "The response at /robots.txt did not contain a usable robots file. Check what this origin serves to crawlers.",
    partial: "Crawlers may access an origin whose /robots.txt returns a 4xx or contains no rules. A readable file can specify different rules for individual crawlers.",
    default: "Crawlers consult the robots.txt file on each origin for its crawling policy.",
  },
  crawler_policy_gptbot: "GPTBot collects content that may be used to improve OpenAI models. ChatGPT search and user-initiated retrieval use separate agents.",
  crawler_policy_claudebot: "ClaudeBot gathers material for model development. Claude search and user-requested reads use separate agents.",
  crawler_policy_ccbot: "CCBot collects pages for the Common Crawl dataset. Its robots rules govern which pages it may crawl.",
  crawler_policy_google_extended: "Google-Extended controls use of crawled content for Gemini training and grounding in certain Google products.",
  crawler_policy_applebot_extended: "Applebot-Extended controls use of crawled content for training Apple foundation models.",
  crawler_policy_perplexitybot: "PerplexityBot crawls for search. Robots rules can restrict which pages it may retrieve.",
  // Keep archived report IDs recognizable in offline comparisons.
  crawler_policy_googlebot: "Googlebot crawls for Google Search.",
  crawler_policy_bingbot: "Bingbot crawls for Bing Search.",
  meta_robots: "Page-level robots directives tell supporting crawlers how to index a page or follow its links.",
  x_robots_tag: "X-Robots-Tag delivers indexing and presentation directives with an HTTP response.",

  // Bridge 2: Standards
  markdown_negotiation: {
    pass: "Your server returns markdown via content negotiation — AI agents get clean, token-efficient content instead of parsing HTML.",
    fail: "Your server doesn't support markdown content negotiation — AI agents must parse raw HTML, using ~5x more tokens.",
    partial: "Your server signals AI content permissions but doesn't return markdown — agents know they're welcome but still get HTML.",
    default: "Markdown content negotiation (Accept: text/markdown) lets AI agents request clean, token-efficient content instead of HTML.",
  },
  sitemap: {
    pass: "Your XML sitemap helps AI agents discover all your pages and API resources efficiently without crawling.",
    fail: "Without a sitemap, AI agents must crawl your product surface blindly — they may miss important pages and API resources.",
    partial: "Your sitemap exists but contains no URLs — AI agents can't use it to discover your content.",
    default: "An XML sitemap gives AI agents a complete map of your pages and resources.",
  },
  graphql_endpoint: {
    pass: "Your GraphQL endpoint with introspection lets AI agents discover your entire API schema and build queries automatically.",
    fail: "No GraphQL endpoint found — if you offer a GraphQL API, AI agents can't discover it.",
    partial: "A GraphQL endpoint was detected but introspection is disabled or requires authentication — AI agents know it exists but can't discover the schema.",
    default: "A GraphQL endpoint with introspection enabled lets AI agents explore your API schema and construct queries without documentation.",
  },
  openapi_spec: {
    pass: "Your OpenAPI spec lets AI agents discover and correctly call your API endpoints automatically.",
    fail: "Without an OpenAPI spec, AI agents can't discover or correctly call your endpoints — they're locked out of programmatic access.",
    partial: "Your OpenAPI spec was detected but may not be fully parseable by AI agents.",
    default: "An OpenAPI spec is the machine-readable contract that lets AI agents use your API.",
  },
  llms_txt: {
    pass: "Your llms.txt helps AI agents understand what your product surface offers without crawling every page.",
    fail: "Without llms.txt, AI agents must crawl your entire product surface to understand what you offer — most won't bother.",
    partial: "Your llms.txt exists but may lack structured sections or links — AI agents get limited navigational value without these.",
    default: "llms.txt provides a structured overview of your product surface purpose-built for large language models.",
  },
  llms_full_txt: {
    pass: "Your llms-full.txt gives AI agents comprehensive content for deep understanding.",
    fail: "Without llms-full.txt, AI agents only have the summary from llms.txt — they lack the depth needed for detailed answers about your product.",
    partial: "Your llms-full.txt exists but is very short — AI agents need more comprehensive content for deep understanding.",
    default: "llms-full.txt provides comprehensive product content that gives AI agents deep context beyond the llms.txt summary.",
  },
  mcp_endpoint: {
    pass: "A recognized MCP declaration advertises support. A client can use its connection instructions to verify protocol access.",
    fail: "Inspect the declaration at /.well-known/mcp.json or publish a link to your supported MCP configuration.",
    default: "This check reads a published declaration and records text references separately.",
  },
  json_ld: {
    pass: "Your JSON-LD lets AI agents extract structured entities, relationships, and attributes from your pages.",
    fail: "Without JSON-LD, AI agents can only read your text — they can't extract structured meaning from your content.",
    default: "JSON-LD structured data helps AI agents understand what your content means, not just what it says.",
  },
  schema_org: {
    pass: "Your Schema.org markup gives AI agents a shared vocabulary to extract structured data from your pages.",
    fail: "Without Schema.org markup, AI agents lack a standard vocabulary for understanding your content's structure.",
    default: "Schema.org provides the shared vocabulary AI agents use to interpret structured data on your pages.",
  },
  security_txt:
    "security.txt tells AI agents and automated systems how to report security issues. Its presence signals operational maturity.",
  standards_a2a_agent_card: {
    pass: "Your A2A Agent Card lets other AI agents discover your agent's capabilities and communication protocols.",
    fail: "Publish an A2A Agent Card at /.well-known/agent-card.json so other agents can discover your agent.",
    default: "The A2A Agent Card at /.well-known/agent-card.json describes the capabilities your agent offers.",
  },

  // Bridge 3: Separation
  api_presence: {
    pass: "The scan found evidence of an API. The Separation summary identifies the strongest observation.",
    fail: "The checked sources gave an integrator no indication of an API.",
    default: "API presence signals tell AI agents your product has a programmatic interface, not just web pages.",
  },
  developer_docs: {
    pass: "The inventory identifies published documentation links and the pages verified at their destinations.",
    fail: "The checked links and paths yielded no developer documentation.",
    default: "Developer documentation is where AI agents learn how to build integrations with your product.",
  },
  sdk_references: {
    pass: "A package registry reference or installation command gives an integrator a client library to investigate.",
    fail: "The checked sources yielded no package registry references or installation commands.",
    default: "SDK and package references tell AI agents which languages your API supports and how to get started.",
  },
  webhook_support: {
    pass: "The recorded signals identify where an integrator can look for event delivery support.",
    fail: "The checked sources yielded no webhook evidence.",
    default: "Webhooks enable AI agents to receive real-time events instead of polling your API.",
  },

  // Bridge 4: Schema
  schema_operation_ids: {
    pass: "Each operation has a unique operationId, so agents can reference it by name.",
    fail: "Missing or shared operation IDs prevent agents from reliably referencing operations by name.",
    default: "operationId is the machine-readable function name that AI agents use to call your API endpoints.",
  },
  schema_types_defined: {
    pass: "The inspected request and successful-response schemas declare their types.",
    fail: "Schemas lack type definitions — agents cannot determine the shape of data to send or expect.",
    default: "Typed schemas tell AI agents exactly what data structures your API accepts and returns.",
  },
  schema_error_responses: {
    pass: "Error responses have structured schemas — agents can programmatically handle failures.",
    fail: "Error responses lack schemas — agents cannot distinguish or handle different failure modes.",
    default: "Structured error schemas let AI agents understand and recover from API failures automatically.",
  },
  schema_required_fields: {
    pass: "Request schemas declare required fields — agents know exactly which parameters are mandatory.",
    fail: "Request schemas don't declare required fields — agents must guess which parameters are mandatory.",
    default: "The required field array tells AI agents which parameters they must provide vs. which are optional.",
  },
  schema_descriptions: {
    pass: "Fields and parameters have descriptions — agents understand what each value means.",
    fail: "Fields lack descriptions — agents must infer parameter meaning from names alone.",
    partial: "Some fields have descriptions but coverage is incomplete — agents have partial context.",
    default: "Field descriptions are the documentation AI agents read to understand how to use each parameter.",
  },

  // Bridge 5: Context
  context_rate_limit_headers: {
    pass: "Rate-limit headers present — agents can pace requests and avoid throttling.",
    fail: "No rate-limit headers found — agents must guess at request limits and risk being throttled.",
    default: "Rate-limit headers (X-RateLimit-Limit, Retry-After) tell AI agents how fast they can call your API.",
  },
  context_auth_clarity: {
    pass: "Security schemes are clearly documented and applied — agents know exactly how to authenticate.",
    fail: "No security schemes documented — agents cannot determine how to authenticate with your API.",
    partial: "Security schemes exist but lack descriptions or aren't applied to operations.",
    default: "securitySchemes in the OpenAPI spec tell AI agents which authentication method to use and how.",
  },
  context_auth_legibility: {
    pass: "Auth rejection responses guide agents toward successful authentication with structured errors and documentation links.",
    fail: "Auth rejection returns no guidance — agents cannot determine how to authenticate from the error response.",
    partial: "Auth rejection provides some guidance but is missing key signals (WWW-Authenticate, JSON body, or docs URL).",
    default: "When an AI agent's first unauthenticated request is rejected, the quality of that rejection determines whether the agent can self-onboard.",
  },
  context_tos_url: {
    pass: "Terms of Service URL found — agents can check usage policies before integration.",
    fail: "No Terms of Service URL found — agents cannot verify whether automated access is permitted.",
    default: "A Terms of Service URL lets AI agents (and their operators) verify that API usage is authorized.",
  },
  context_versioning_signal: {
    pass: "API versioning detected — agents can target a stable API version.",
    fail: "No versioning signal found — agents cannot determine which API version they're using.",
    partial: "Version found in spec metadata but not in URL paths or response headers.",
    default: "Versioning signals help AI agents target a stable API version and detect breaking changes.",
  },
  context_contact_info: {
    pass: "Contact info found in spec — agents (or their operators) have a way to report issues.",
    fail: "No contact info in spec — there's no programmatic way for agents to discover support channels.",
    default: "Contact info in the spec gives AI agent operators a way to report integration issues.",
  },
  context_agents_json: {
    pass: "agents.json found — agents can discover your agent interaction policies.",
    fail: "No agents.json found at /.well-known/agents.json.",
    default: "agents.json at /.well-known/ defines policies for how AI agents should interact with your service.",
  },
};

for (const entry of Object.values(explanations)) {
  if (typeof entry === "object") Object.freeze(entry);
}
export const CHECK_EXPLANATIONS = Object.freeze(explanations);

/**
 * Resolve the explanation for a check given its ID and status.
 * Falls back: status-specific → "default" key → plain string → undefined.
 */
export function resolveExplanation(
  checkId: string,
  status: CheckStatus,
): string | undefined {
  const entry = Object.hasOwn(CHECK_EXPLANATIONS, checkId) ? CHECK_EXPLANATIONS[checkId] : undefined;
  if (entry === undefined) return undefined;
  if (typeof entry === "string") return entry;
  return entry[status] ?? entry.default;
}
