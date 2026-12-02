import { describe, it, expect } from "vitest";
import { parseReference, normalizeUrl, extractDomain, resolveRedirectUrl } from "../url.js";

describe("normalizeUrl", () => {
  it("prepends https:// to bare domain", () => {
    const result = normalizeUrl("stripe.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.href).toMatch(/^https:\/\/stripe\.com/);
    }
  });

  it("preserves existing https:// protocol", () => {
    const result = normalizeUrl("https://example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.href).toBe("https://example.com/");
    }
  });

  it("accepts mixed-case HTTPS", () => {
    expect(normalizeUrl("HtTpS://EXAMPLE.COM")).toMatchObject({
      ok: true, href: "https://example.com/",
    });
  });

  it.each(["ftp://example.com", "file:///example.txt", "mailto:account@example.com",
    "https://user:pass@example.com"])("rejects unsupported or credential-bearing input %s", (input) => {
    expect(normalizeUrl(input).ok).toBe(false);
  });

  it("preserves existing http:// protocol", () => {
    const result = normalizeUrl("http://example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.href).toMatch(/^http:\/\/example\.com/);
    }
  });

  it("preserves query strings", () => {
    const result = normalizeUrl("example.com/path?q=1");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.href).toContain("?q=1");
    }
  });

  it("preserves ports and extracts domain without port", () => {
    const result = normalizeUrl("example.com:8080");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.domain).toBe("example.com");
      expect(result.href).toContain(":8080");
    }
  });

  it("handles protocol-relative input (//example.com)", () => {
    const result = normalizeUrl("//example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.href).toMatch(/^https:\/\/example\.com/);
    }
  });

  it("lowercases domain", () => {
    const result = normalizeUrl("EXAMPLE.COM");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.domain).toBe("example.com");
    }
  });

  it.each(["https:example.com", "http:example.com", "HTTPS:/example.com", "http:/example.com"])(
    "rejects an HTTP(S) scheme without // in %s", input => {
      expect(normalizeUrl(input)).toEqual({ ok: false, error: "An HTTP or HTTPS scheme must be followed by //" });
    });

  // rc.8 accepted a single-label host with a port; rc.9 treats "staging:" as an unknown scheme.
  it("rejects single-label host:port input as an invalid URL (rc.9 behaviour)", () => {
    const result = normalizeUrl("staging:8443");
    expect(result.ok).toBe(false);
    // The wording after the first sentence is not pinned here.
    if (!result.ok) expect(result.error).toMatch(/^Invalid URL\. Provide an HTTP or HTTPS address without credentials/);
  });

  it.each(["localhost:8443", "LOCALHOST:8443", "example.com:8443", "staging.internal:8443/path"])(
    "accepts a dotted or localhost host:port input %s", input => {
      expect(normalizeUrl(input)).toMatchObject({ ok: true, href: expect.stringMatching(/^https:\/\//) });
    });

  it("returns error for empty string", () => {
    const result = normalizeUrl("");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("Empty URL");
    }
  });

  it("returns an error for a non-string URL from a JavaScript caller", () => {
    // @ts-expect-error JavaScript callers bypass the parameter type.
    expect(normalizeUrl(null).ok).toBe(false);
  });

  it("returns error for whitespace only", () => {
    const result = normalizeUrl("   ");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("Empty URL");
    }
  });

  it("explains how to scan a single-label host with a port", () => {
    expect(normalizeUrl("staging:8443")).toEqual({ ok: false, error: expect.stringContaining("include the scheme for a host name without a dot, as in https://staging:8443.") });
    for (const input of ["a b:80", "staging:99999", "123:99999"]) {
      expect(normalizeUrl(input)).toEqual({ ok: false, error: "Invalid URL. Provide an HTTP or HTTPS address without credentials." });
    }
    expect(normalizeUrl("https://staging:8443")).toMatchObject({ ok: true, baseUrl: "https://staging:8443" });
  });

  it("returns error for invalid URL", () => {
    const result = normalizeUrl("not a url at all !@#$");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Invalid URL/);
    }
  });
});

describe("extractDomain", () => {
  it("extracts hostname from URL with port and path", () => {
    expect(extractDomain("https://api.example.com:8080/path")).toBe(
      "api.example.com",
    );
  });

  it("extracts hostname from simple URL", () => {
    expect(extractDomain("https://example.com")).toBe("example.com");
  });
});

describe("resolveRedirectUrl", () => {
  it("resolves relative path against current URL", () => {
    const result = resolveRedirectUrl("/login", "https://example.com/page");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url).toBe("https://example.com/login");
    }
  });

  it("resolves absolute URL (ignores current URL)", () => {
    const result = resolveRedirectUrl(
      "https://other.com/page",
      "https://example.com",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url).toBe("https://other.com/page");
    }
  });

  it("resolves protocol-relative URL", () => {
    const result = resolveRedirectUrl(
      "//cdn.example.com/file",
      "https://example.com",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url).toBe("https://cdn.example.com/file");
    }
  });

  it("resolves relative path with ..", () => {
    const result = resolveRedirectUrl("../other", "https://example.com/a/b");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.url).toBe("https://example.com/other");
    }
  });

  it.each(["data:text/plain,hello", "file:///example.txt", "https://user@example.org"])
    ("rejects unsupported or credential-bearing redirect %s", (location) => {
      expect(resolveRedirectUrl(location, "https://example.com").ok).toBe(false);
    });

  it("returns error for empty Location header", () => {
    const result = resolveRedirectUrl("", "https://example.com");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("Empty Location header");
    }
  });

  it("returns error for whitespace-only Location header", () => {
    const result = resolveRedirectUrl("   ", "https://example.com");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("Empty Location header");
    }
  });
});

describe("fetched URL references", () => {
  const base = "https://example.test/docs/";
  const label = "a".repeat(63);
  it("checks the host independently of credentials, port and path", () => {
    const reference = `https://${label}:secret@${label}:8443/${label.repeat(2)}`;
    expect(parseReference(reference)?.href).toBe(new URL(reference).href);
    expect(parseReference(`//${label}a/path`, base)).toBeNull();
    expect(parseReference("https://" + ["a".repeat(63), label, label, label, "x"].join("."))).toBeNull();
    expect(parseReference(`https://[2001:db8::1]:8443/${label}`)?.hostname).toBe("[2001:db8::1]");
  });
  it("accepts encoded labels, international dots and same-scheme relative paths", () => {
    for (const reference of [`https://${"%61".repeat(63)}.test/`, `https://${label}。${label}/`, `https:${label.repeat(2)}`]) {
      expect(parseReference(reference, base)?.href).toBe(new URL(reference, base).href);
    }
    expect(parseReference(`https://${"%61".repeat(64)}.test/`)).toBeNull();
  });
});
