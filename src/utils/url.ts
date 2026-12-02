/** Result of successful URL normalization */
export interface NormalizeUrlOk {
  ok: true;
  /** Full normalized URL (e.g., "https://example.com/path") */
  href: string;
  /** Hostname extracted from URL (e.g., "example.com") */
  domain: string;
  /** Origin: protocol + host (e.g., "https://example.com") */
  baseUrl: string;
}

/** Result of failed URL normalization */
export interface NormalizeUrlErr {
  ok: false;
  error: string;
}

/** Discriminated union result -- never throws */
export type NormalizeUrlResult = NormalizeUrlOk | NormalizeUrlErr;

/** Inspect only the authority of a special URL before Node runs its IDNA conversion. */
function hasOverlongHost(reference: string, base?: string): boolean {
  if (reference.length <= 63) return false;
  const clean = reference.replace(/[\t\r\n]/g, "").replace(/^[\0-\x20]+/, "");
  let end = clean.length;
  while (end && clean.charCodeAt(end - 1) <= 0x20) end--;
  const input = clean.slice(0, end);
  const scheme = /^(?:https?|wss?|ftp|file):/i.exec(input)?.[0].toLowerCase();
  const rest = scheme ? input.slice(scheme.length) : input;
  const slashes = /^[\\/]+/.exec(rest)?.[0].length ?? 0;
  const baseScheme = /^[a-z]+:/i.exec(base ?? "")?.[0].toLowerCase();
  const file = (scheme ?? baseScheme) === "file:";
  // Same-scheme references without // resolve as paths. A file URL uses
  // exactly two slashes before its authority (file:///path has no host).
  if (file ? slashes !== 2 : slashes < 2 && (!scheme || scheme === baseScheme)) return false;
  const authority = /^[^\\/?#]*/.exec(rest.slice(slashes))![0];
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  if (hostPort.startsWith("[")) return hostPort.indexOf("]") > 63;
  let host = hostPort.split(":", 1)[0];
  // Even a percent-encoded four-byte code point takes at most 12 characters.
  if (host.length > 255 * 12) return true;
  if (host.includes("%")) {
    try { host = decodeURIComponent(host); } catch { return true; }
  }
  const labels = host.replace(/[\u3002\uff0e\uff61]/g, ".").split(".");
  return Array.from(host).length > 255 || labels.some(label => Array.from(label).length > 63);
}

/** Parse a reference read from an untrusted document. */
export function parseReference(reference: string, base?: string): URL | null {
  if (hasOverlongHost(reference, base)) return null;
  const url = URL.parse(reference, base);
  // IDNA conversion can lengthen even a short Unicode label.
  if (url && /^(?:https?|wss?|ftp|file):$/.test(url.protocol) && url.hostname.length > 63 &&
      (url.hostname.length > 255 || url.hostname.split(".").some(label => label.length > 63))) return null;
  return url;
}

/** Only HTTP(S) requests without URL credentials are valid scan targets. */
export function parseHttpUrl(input: string, base?: string): URL {
  const url = parseReference(input, base);
  if (!url) throw new TypeError("Invalid URL");
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Expected an HTTP or HTTPS URL");
  }
  if (url.username || url.password) {
    throw new TypeError("URL credentials are unsupported");
  }
  return url;
}

/**
 * Normalize a user-provided URL string into a fully-qualified URL.
 *
 * - Trims whitespace
 * - Prepends `https://` if no protocol is present
 * - Strips leading `//` before prepending protocol
 * - Returns a discriminated union -- never throws
 */
export function normalizeUrl(input: string): NormalizeUrlResult {
  if (typeof input !== "string") return { ok: false, error: "Expected a URL string" };
  const trimmed = input.trim();

  if (trimmed === "") {
    return { ok: false, error: "Empty URL" };
  }

  let raw = trimmed;
  if (/^https?:/i.test(raw) && !/^https?:\/\//i.test(raw)) {
    return { ok: false, error: "An HTTP or HTTPS scheme must be followed by //" };
  }

  // Add protocol if missing
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  const portMatch = /^([^/?#:@]+):\d+(?:[/?#]|$)/.exec(raw);
  const isHostWithPort = portMatch && (portMatch[1].includes(".") || portMatch[1].toLowerCase() === "localhost");
  if (!hasScheme || isHostWithPort) {
    // Strip leading // if present (protocol-relative)
    if (raw.startsWith("//")) {
      raw = raw.slice(2);
    }
    raw = "https://" + raw;
  }

  try {
    const url = parseHttpUrl(raw);
    return {
      ok: true,
      href: url.href,
      domain: url.hostname, // URL constructor lowercases hostname
      baseUrl: url.origin,
    };
  } catch {
    // "staging:8443" parses as scheme "staging"; hint only when the https:// form it suggests is itself accepted.
    const generic = "Invalid URL. Provide an HTTP or HTTPS address without credentials.";
    if (!portMatch || isHostWithPort) return { ok: false, error: generic };
    try {
      parseHttpUrl("https://" + trimmed);
    } catch {
      return { ok: false, error: generic };
    }
    return { ok: false, error: `${generic.slice(0, -1)}; include the scheme for a host name without a dot, as in https://${trimmed}.` };
  }
}

/**
 * Extract the hostname from a URL string.
 *
 * Assumes the URL is already normalized (has protocol).
 * Throws on invalid URL -- caller must normalize first.
 */
export function extractDomain(url: string): string {
  return new URL(url).hostname;
}

/** Result of successful redirect resolution */
export interface ResolveRedirectOk {
  ok: true;
  url: string;
}

/** Result of failed redirect resolution */
export interface ResolveRedirectErr {
  ok: false;
  error: string;
}

/** Discriminated union for redirect resolution */
export type ResolveRedirectResult = ResolveRedirectOk | ResolveRedirectErr;

/**
 * Resolve a Location header value against the current URL.
 *
 * Handles absolute, relative, and protocol-relative Location values.
 * Returns a discriminated union -- never throws.
 */
export function resolveRedirectUrl(
  locationHeader: string,
  currentUrl: string,
): ResolveRedirectResult {
  const trimmed = locationHeader.trim();

  if (trimmed === "") {
    return { ok: false, error: "Empty Location header" };
  }

  try {
    const resolved = parseHttpUrl(trimmed, currentUrl).href;
    return { ok: true, url: resolved };
  } catch {
    return { ok: false, error: "Invalid redirect URL" };
  }
}
