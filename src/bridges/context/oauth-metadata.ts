import { httpGet } from "../../utils/http-client.js";

type Verification = "verified" | "external" | "invalid_binding" | "unavailable";
export interface OAuthObservation {
  resourceMetadata: string;
  verification: Verification;
  resourceMetadataHasQuery?: true;
  issuer?: string;
  registrationEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  registrationHasQuery?: true;
  deviceAuthorizationHasQuery?: true;
}

// Commas separate challenges and parameters outside quoted strings (RFC 9110).
function bearerMetadata(header: string): string | undefined {
  if (header.length > 8192) return;
  let part = "", quoted = false, escaped = false;
  const parts: string[] = [];
  for (const char of header) {
    if (char === "," && !quoted) {
      parts.push(part.trim());
      part = "";
      continue;
    }
    part += char;
    if (escaped) escaped = false;
    else if (quoted && char === "\\") escaped = true;
    else if (char === '"') quoted = !quoted;
  }
  if (quoted) return;
  parts.push(part.trim());
  let bearer = false;
  let result: string | undefined;
  for (const item of parts) {
    let parameter = item;
    const scheme = /^([\w!#$%&'*+.^`|~-]+)(?:[ \t]+(?![ \t]*=)(.*)|$)/.exec(item);
    if (scheme) {
      bearer = scheme[1].toLowerCase() === "bearer";
      parameter = scheme[2] ?? "";
    }
    if (!bearer) continue;
    const match = /^resource_metadata\s*=\s*"([^"\\]+)"$/i.exec(parameter);
    if (match) {
      if (result !== undefined) return;
      result = match[1];
    }
  }
  return result;
}

function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 8192 || !/^https:\/\//i.test(value) || /[\s\\]/u.test(value)) return;
  const url = URL.parse(value);
  if (url?.protocol === "https:" && !url.username && !url.password && !value.includes("#")) return url;
}

// Store only the public location, even when the advertised metadata URL had a query.
function display(url: URL): string { return url.origin + url.pathname; }

async function document(url: URL, timeout: number): Promise<Record<string, unknown> | undefined> {
  const response = await httpGet(url.href, { timeout, retry: false, maxRedirects: 0,
    maxBodyBytes: 64 * 1024, headers: { Accept: "application/json" } });
  if (!response.ok || response.url !== url.href || response.status !== 200 || response.bodyIncomplete ||
      response.headers["content-range"] !== undefined || response.redirects.length || response.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") return;
  try {
    const data: unknown = JSON.parse(response.body);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* An unreadable document cannot establish a binding. */ }
}

/** RFC 9728 section 3.3 and RFC 8414 section 3.3 bind the two documents to this GET. */
export async function observeOAuth(header: string, resource: string, timeout: number): Promise<OAuthObservation | undefined> {
  const metadata = httpsUrl(bearerMetadata(header));
  if (!metadata) return;
  const origin = new URL(resource).origin;
  const observation: OAuthObservation = { resourceMetadata: display(metadata), verification: "external" };
  if (metadata.search) observation.resourceMetadataHasQuery = true;
  if (metadata.origin !== origin) return observation;
  observation.verification = "unavailable";
  const protectedResource = await document(metadata, timeout);
  if (!protectedResource) return observation;
  if (protectedResource.resource !== resource) return { ...observation, verification: "invalid_binding" };
  if (!Array.isArray(protectedResource.authorization_servers)) return observation;
  const issuers: { value: string; url: URL }[] = [];
  for (const value of protectedResource.authorization_servers) {
    const url = httpsUrl(value);
    if (url && typeof value === "string" && !value.includes("?")) issuers.push({ value, url });
  }
  const entry = issuers.find(({ url }) => url.origin === origin) ?? issuers[0];
  if (!entry) return observation;
  observation.issuer = entry.value;
  if (entry.url.origin !== origin) return { ...observation, verification: "external" };
  const path = entry.url.pathname.replace(/\/$/, "");
  const server = await document(new URL("/.well-known/oauth-authorization-server" + path, origin), timeout);
  if (!server) return observation;
  if (server.issuer !== entry.value) return { ...observation, verification: "invalid_binding" };
  observation.verification = "verified";
  const registration = httpsUrl(server.registration_endpoint);
  const device = httpsUrl(server.device_authorization_endpoint);
  if (registration) {
    observation.registrationEndpoint = display(registration);
    if (registration.search) observation.registrationHasQuery = true;
  }
  if (device) {
    observation.deviceAuthorizationEndpoint = display(device);
    if (device.search) observation.deviceAuthorizationHasQuery = true;
  }
  return observation;
}

export function oauthObservationLines(check: { id: string; data?: Record<string, unknown> }): string[] {
  if (check.id !== "context_auth_legibility" || !check.data?.oauth) return [];
  const observation = check.data.oauth as OAuthObservation;
  const status: Record<Verification, string> = {
    verified: "Matched protected resource and issuer metadata.",
    external: "External metadata link. Verification is pending on that origin.",
    invalid_binding: "Verify that the metadata resource and issuer exactly identify the advertised locations.",
    unavailable: "Repeat the scan after the metadata document is available as complete HTTP 200 JSON.",
  };
  const location = (path: string, hasQuery?: true) => path + (hasQuery ? " (query omitted)" : "");
  const rows = ["Advertised resource metadata: " + location(observation.resourceMetadata, observation.resourceMetadataHasQuery), status[observation.verification]];
  if (observation.issuer) rows.push("Advertised issuer: " + observation.issuer);
  if (observation.registrationEndpoint) rows.push("Advertised registration endpoint: " + location(observation.registrationEndpoint, observation.registrationHasQuery));
  if (observation.deviceAuthorizationEndpoint) rows.push("Advertised device authorization endpoint: " + location(observation.deviceAuthorizationEndpoint, observation.deviceAuthorizationHasQuery));
  return rows;
}
