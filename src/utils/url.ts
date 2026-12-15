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

/**
 * Longest URL a scan uses, measured after normalization. parseReference gives null for a longer one, so a check
 * that reads a document's references neither requests, counts nor records it, and the HTTP client refuses one
 * built any other way. Servers commonly refuse a longer request line, and a few copies of an unbounded one can
 * outgrow a bridge report.
 */
export const MAX_URL_LENGTH = 8192;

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

function parseWithin(reference: string, base: string | undefined, maxLength: number): URL | null {
  if (hasOverlongHost(reference, base)) return null;
  const url = URL.parse(reference, base);
  if (!url || !/^(?:https?|wss?|ftp|file):$/.test(url.protocol)) return url;
  if (url.href.length > maxLength) return null;
  // IDNA conversion can lengthen even a short Unicode label.
  if (url.hostname.length > 63 &&
      (url.hostname.length > 255 || url.hostname.split(".").some(label => label.length > 63))) return null;
  return url;
}

/** Parse a reference read from an untrusted document. */
export function parseReference(reference: string, base?: string): URL | null {
  return parseWithin(reference, base, MAX_URL_LENGTH);
}

/**
 * The base a `<base href>` gives a document's relative links. An href that does not parse leaves the document URL
 * in place, as in HTML. One that parses to anything but an http(s) URL the scan can use gives no base (null): no
 * link under it is one the scan follows, and resolving each link against it would read its whole length again.
 *
 * A base is usable when it fits up to the end of its path. No link inherits its fragment, and only an empty or
 * fragment-only link inherits its query, so the fragment is dropped and a query that does not fit is cut just
 * past the limit: such a link is still too long, as under the whole base, and every other link resolves as under it.
 */
export function documentBase(href: string, documentUrl?: string): string | null | undefined {
  const base = parseWithin(href, documentUrl, Infinity);
  if (!base) {
    // A host too long to be one was refused unparsed. Parsing it here to learn whether it is valid would cost as much.
    return hasOverlongHost(href, documentUrl) || URL.canParse(href, documentUrl) ? null : documentUrl;
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") return null;
  if (base.href.length <= MAX_URL_LENGTH) return base.href;
  base.hash = "";
  // "?" is escaped everywhere before the query of an http(s) URL.
  const query = base.href.indexOf("?");
  if ((query < 0 ? base.href.length : query) > MAX_URL_LENGTH) return null;
  // Keep at least one character of the query: an empty one may not be inherited at all.
  return base.href.slice(0, Math.max(MAX_URL_LENGTH + 1, query + 2));
}

/** The scan target a reference names within a length, or why it names none. */
function scanTarget(input: string, base: string | undefined, maxLength: number): URL | string {
  const url = parseWithin(input, base, maxLength);
  if (!url) return "Invalid URL";
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Expected an HTTP or HTTPS URL";
  if (url.username || url.password) return "URL credentials are unsupported";
  return url;
}

/** Only HTTP(S) requests without URL credentials are valid scan targets. */
export function parseHttpUrl(input: string, base?: string): URL {
  const url = scanTarget(input, base, MAX_URL_LENGTH);
  if (typeof url === "string") throw new TypeError(url);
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
    if (url.hostname.length > 1 && url.hostname.endsWith(".")) url.hostname = url.hostname.slice(0, -1);
    return {
      ok: true,
      href: url.href,
      domain: url.hostname, // URL constructor lowercases hostname
      baseUrl: url.origin,
    };
  } catch {
    // A typo is not what to look for in a target refused only for its length.
    const tooLong: NormalizeUrlErr = { ok: false, error: `URL exceeds ${MAX_URL_LENGTH} characters in its encoded form.` };
    if (typeof scanTarget(raw, undefined, Infinity) !== "string") return tooLong;
    // "staging:8443" parses as scheme "staging"; hint only when the https:// form it suggests is itself accepted.
    const generic = "Invalid URL. Provide an HTTP or HTTPS address without credentials.";
    if (!portMatch || isHostWithPort) return { ok: false, error: generic };
    const suggested = scanTarget("https://" + trimmed, undefined, Infinity);
    if (typeof suggested === "string") return { ok: false, error: generic };
    // The hint would only lead to the form that is refused for its length.
    if (suggested.href.length > MAX_URL_LENGTH) return tooLong;
    return { ok: false, error: `${generic.slice(0, -1)}; include the scheme for a host name without a dot, as in ${suggested.origin}.` };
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

/**
 * Whether `url` is on the scan origin or its canonical twin: the same host with or without a
 * leading `www.`, on the same port, over the same scheme or upgraded from http to https.
 * Sites commonly redirect between these. Any other host is a different site.
 */
export function sameSiteOrigin(url: URL, base: URL): boolean {
  const host = (value: URL) => value.hostname.replace(/^www\./, "");
  return (url.protocol === "https:" || url.protocol === "http:") &&
    (url.protocol === base.protocol || base.protocol === "http:") &&
    url.port === base.port && host(url) === host(base);
}

/** The origin a same-site homepage redirect landed on; otherwise the scan origin. */
export function effectiveOrigin(baseUrl: string, pageUrl: string | undefined): string {
  const base = new URL(baseUrl);
  const page = pageUrl === undefined ? null : parseReference(pageUrl);
  return page && sameSiteOrigin(page, base) ? page.origin : base.origin;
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
  /** The target is a valid scan target in every respect but its length. */
  tooLong?: true;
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

  const target = scanTarget(trimmed, currentUrl, MAX_URL_LENGTH);
  if (typeof target !== "string") return { ok: true, url: target.href };
  // A target refused for its length alone may well exist: the scan declines to request it.
  if (typeof scanTarget(trimmed, currentUrl, Infinity) !== "string") return { ok: false, error: "Redirect URL too long", tooLong: true };
  return { ok: false, error: "Invalid redirect URL" };
}
