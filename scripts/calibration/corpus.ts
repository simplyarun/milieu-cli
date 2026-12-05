// Original synthetic representations. No fixture contains vendor text or account details.
export const origin = "https://catalog.example";
export type Label = "positive" | "negative" | "unknown";
export type Capability = "mcp-declaration" | "developer-docs" | "oauth-registration";
export type Reply = { status: number; headers?: Record<string, string>; body?: string } | "timeout";
type Routes = Record<string, Reply>;
interface Case {
  id: string;
  capability: Capability;
  label: Label;
  observation: string;
  routes: Routes;
}
// Metadata applies to every case in the named group. Each route is relative to origin.
export const reviewed = "2026-12-01";
export const sources = {
  "mcp-declaration": {
    stage: "published declaration", check: "mcp_endpoint",
    snapshot: "https://github.com/simplyarun/milieu-cli/tree/7a4748a7575b88fabe9ee6f4285226975399d8b8",
    firstParty: "https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle",
  },
  "developer-docs": {
    stage: "verified docs representation", check: "developer_docs",
    snapshot: "https://github.com/itspsneha/agentsready-data/commit/1d15dbbf009a839406a3a7b1ae6d39218c25dc09",
    firstParty: "https://github.com/simplyarun/milieu-cli/blob/7a4748a7575b88fabe9ee6f4285226975399d8b8/src/bridges/separation/published-routes.ts",
  },
  "oauth-registration": {
    stage: "issuer-bound advertisement", check: "context_auth_legibility",
    snapshot: "https://www.rfc-editor.org/rfc/rfc9728.html",
    firstParty: "https://www.rfc-editor.org/rfc/rfc8414.html",
  },
} satisfies Record<Capability, object>;

const html = (body: string): Reply => ({ status: 200, body, headers: { "content-type": "text/html" } });
const json = (body: unknown): Reply => ({ status: 200, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const mcp = "/.well-known/mcp.json";
const resource = "/v1/catalog";
const resourceMetadata = "/.well-known/oauth-protected-resource/v1/catalog";
const serverMetadata = "/.well-known/oauth-authorization-server";
const server = { issuer: origin, registration_endpoint: origin + "/register", device_authorization_endpoint: origin + "/device" };
const api = {
  openapi: "3.1.0", info: { title: "Synthetic Catalog", version: "1" },
  paths: { [resource]: { get: { operationId: "readCatalog", security: [{ bearer: [] }], responses: { 200: { description: "Catalog" } } } } },
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
};
const challenge = (value: string): Reply => ({
  status: 401, headers: { "www-authenticate": value, "content-type": "application/json" }, body: '{"error":"access_required"}',
});
const chain: Routes = {
  "/openapi.json": json(api),
  [resource]: challenge('Bearer resource_metadata="' + origin + resourceMetadata + '"'),
  [resourceMetadata]: json({ resource: origin + resource, authorization_servers: [origin] }),
  [serverMetadata]: json(server),
};
export const defaults: Routes = {
  "/": html("<html><title>Catalog</title><h1>Catalog</h1><p>Browse our public catalog.</p></html>"),
  "/robots.txt": { status: 200, body: "User-agent: *\nAllow: /\n", headers: { "content-type": "text/plain" } },
};
const linkedHome = html('<h1>Catalog</h1><a href="/docs">Developer documentation</a>');
export const cases: Case[] = [
  { id: "mcp-tools", capability: "mcp-declaration", label: "positive", observation: "A populated tool has a name and an input schema.",
    routes: { [mcp]: json({ tools: [{ name: "read_catalog", description: "Read a catalog item.", inputSchema: { type: "object" } }] }) } },
  { id: "mcp-tools-string", capability: "mcp-declaration", label: "negative", observation: "A string in tools is not a tool declaration.",
    routes: { [mcp]: json({ tools: "garden" }) } },
  { id: "mcp-empty-map", capability: "mcp-declaration", label: "negative", observation: "The server map has no entries.",
    routes: { [mcp]: json({ mcpServers: {} }) } },
  { id: "mcp-article", capability: "mcp-declaration", label: "negative", observation: "An editorial article discusses the protocol. The declaration location returns 404.",
    routes: { "/": html("<h1>News</h1><p>Today's reading group discussed the Model Context Protocol.</p>") } },
  { id: "mcp-404", capability: "mcp-declaration", label: "negative", observation: "The checked declaration path returned 404.", routes: {} },
  { id: "mcp-timeout", capability: "mcp-declaration", label: "unknown", observation: "The declaration response was unavailable.",
    routes: { [mcp]: "timeout" } },
  { id: "docs-quickstart", capability: "developer-docs", label: "positive", observation: "The published page provides a concrete quickstart.",
    routes: { "/": linkedHome, "/docs": html("<title>Catalog API documentation</title><h1>API quickstart</h1><p>Read a catalog item with the GET method.</p><pre>GET /v1/catalog</pre>") } },
  { id: "docs-home-redirect", capability: "developer-docs", label: "negative", observation: "The published docs route returns to the product homepage.",
    routes: { "/": linkedHome, "/docs": { status: 302, headers: { location: "/" } } } },
  { id: "docs-login", capability: "developer-docs", label: "negative", observation: "The observed representation is a sign-in form.",
    routes: { "/": linkedHome, "/docs": html('<html><title>Sign in</title><h1>Sign in</h1><form action="/login"><input type="password"><button>Log in</button></form></html>') } },
  { id: "docs-404", capability: "developer-docs", label: "negative", observation: "All conventional paths returned 404; the homepage lists no documentation.", routes: {} },
  { id: "docs-incomplete", capability: "developer-docs", label: "unknown", observation: "Only a partial representation was available.",
    routes: { "/": linkedHome, "/docs": { status: 206, headers: { "content-type": "text/html", "content-range": "bytes 0-20/400" }, body: "<h1>Catalog quickstar" } } },
  { id: "oauth-bound", capability: "oauth-registration", label: "positive", observation: "Resource and issuer match. Registration and device URLs are advertised.", routes: chain },
  { id: "oauth-wrong-resource", capability: "oauth-registration", label: "negative", observation: "The document names a different protected resource.",
    routes: { ...chain, [resourceMetadata]: json({ resource: origin + "/other", authorization_servers: [origin] }) } },
  { id: "oauth-wrong-issuer", capability: "oauth-registration", label: "negative", observation: "The authorization document identifies a different issuer.",
    routes: { ...chain, [serverMetadata]: json({ ...server, issuer: "https://different.example" }) } },
  { id: "oauth-key-scheme", capability: "oauth-registration", label: "negative", observation: "The protected GET advertises an ordinary API-key challenge.",
    routes: { ...chain, [resource]: challenge('ApiKey realm="catalog"') } },
  { id: "oauth-external", capability: "oauth-registration", label: "unknown", observation: "Document refers to a separate issuer outside the scanned origin.",
    routes: { ...chain, [resourceMetadata]: json({ resource: origin + resource, authorization_servers: ["https://identity.example"] }) } },
  { id: "oauth-unread", capability: "oauth-registration", label: "unknown", observation: "The advertised resource metadata was unavailable.",
    routes: { ...chain, [resourceMetadata]: "timeout" } },
];
