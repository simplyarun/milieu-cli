import { parseReference } from "../../utils/url.js";
import { mediaType } from "../../utils/http-types.js";
import { httpGet } from "../../utils/http-client.js";
import { readJson } from "../standards/probe-evidence.js";

type Verification = "verified" | "external" | "invalid_binding" | "unavailable";
type LocationField = "resourceMetadata" | "issuer" | "registrationEndpoint" | "deviceAuthorizationEndpoint";
export interface OAuthObservation extends Partial<Record<LocationField, string>>, Partial<Record<`${LocationField}Omitted`, true>> {
  verification: Verification;
  resourceMetadataHasQuery?: true;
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
    const scheme = /^([\w!#$%&'*+.^`|~-]+)(?:[ \t]+([^= \t].*)|$)/.exec(item);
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
  const url = parseReference(value);
  if (url?.protocol === "https:" && !url.username && !url.password && !value.includes("#")) return url;
}

// Store only the public location, even when the advertised metadata URL had a query.
function recordLocation(observation: OAuthObservation, field: LocationField, value: string) {
  if (value.length <= 2048) observation[field] = value;
  else observation[`${field}Omitted`] = true;
}

async function document(url: URL, timeout: number): Promise<Record<string, unknown> | undefined | null> {
  const response = await httpGet(url.href, { timeout, retry: false, maxRedirects: 0,
    maxBodyBytes: 64 * 1024, headers: { Accept: "application/json" } });
  if (!response.ok && response.error.kind === "http_error" && [404, 410].includes(response.error.statusCode ?? 0)) return null;
  if (!response.ok || response.url !== url.href || response.status !== 200 || response.bodyIncomplete ||
      response.headers["content-range"] !== undefined || response.redirects.length || mediaType(response.headers) !== "application/json") return;
  try {
    const data: unknown = readJson(response.body);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* An unreadable document cannot establish a binding. */ }
}

/** RFC 9728 section 3.3 and RFC 8414 section 3.3 bind the two documents to this GET. */
export async function observeOAuth(header: string, resource: string, timeout: number): Promise<OAuthObservation | undefined> {
  const metadata = httpsUrl(bearerMetadata(header));
  if (!metadata) return;
  const origin = new URL(resource).origin;
  const observation: OAuthObservation = { verification: "external" };
  recordLocation(observation, "resourceMetadata", metadata.origin + metadata.pathname);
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
  recordLocation(observation, "issuer", entry.value);
  if (entry.url.origin !== origin) return { ...observation, verification: "external" };
  const path = entry.url.pathname.replace(/\/$/, "");
  const candidates = ["/.well-known/oauth-authorization-server" + path, path + "/.well-known/openid-configuration"];
  if (path) candidates.push("/.well-known/openid-configuration" + path);
  let server;
  for (const candidate of candidates) {
    const url = parseReference(candidate, origin);
    if (url?.origin !== origin) continue;
    server = await document(url, timeout);
    if (server !== null) break; // Only a confirmed miss permits trying another discovery location.
  }
  if (!server) return observation;
  if (server.issuer !== entry.value) return { ...observation, verification: "invalid_binding" };
  observation.verification = "verified";
  const registration = httpsUrl(server.registration_endpoint);
  const device = httpsUrl(server.device_authorization_endpoint);
  if (registration) {
    recordLocation(observation, "registrationEndpoint", registration.origin + registration.pathname);
    if (registration.search) observation.registrationHasQuery = true;
  }
  if (device) {
    recordLocation(observation, "deviceAuthorizationEndpoint", device.origin + device.pathname);
    if (device.search) observation.deviceAuthorizationHasQuery = true;
  }
  return observation;
}
