import { describe, it, expect, vi, afterEach } from "vitest";
import { parseReference, documentBase, normalizeUrl, extractDomain, resolveRedirectUrl, sameSiteOrigin, effectiveOrigin } from "../url.js";

describe("normalizeUrl", () => {
  it("normalizes an absolute DNS name to the hostname used by its links", () => {
    expect(normalizeUrl("https://site.test.:8080/docs")).toEqual({
      ok: true, domain: "site.test", baseUrl: "https://site.test:8080", href: "https://site.test:8080/docs",
    });
    expect(normalizeUrl("https://./")).toMatchObject({ ok: true, domain: "." });
  });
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

  it("says a scan target is too long when its length is all that is wrong with it", () => {
    const longest = "https://example.com/" + "a".repeat(8172);
    expect(longest).toHaveLength(8192);
    expect(normalizeUrl(longest)).toMatchObject({ ok: true, href: longest });
    expect(normalizeUrl(longest + "a")).toEqual({ ok: false, error: "URL exceeds 8192 characters in its encoded form." });
    expect(normalizeUrl("example.com/" + "a".repeat(8173))).toEqual({ ok: false, error: "URL exceeds 8192 characters in its encoded form." });
    // The limit is on the URL as it is sent, which is longer than what was typed when characters are escaped.
    expect(normalizeUrl("https://example.com/" + "\u00e9".repeat(1400))).toMatchObject({ ok: false, error: expect.stringMatching(/8192 characters/) });
    expect(normalizeUrl("https://example.com/" + "\u00e9".repeat(1300))).toMatchObject({ ok: true });
    // The scheme hint would only send the user on to this error.
    expect(normalizeUrl("staging:8443/" + "a".repeat(8182))).toEqual({ ok: false, error: "URL exceeds 8192 characters in its encoded form." });
    expect(normalizeUrl("staging:8443/" + "a".repeat(8000))).toEqual({ ok: false, error: expect.stringContaining("include the scheme for a host name without a dot") });
    // The URL the hint suggests is measured as the target itself would be: at most 8,192 characters once escaped.
    const hinted = "staging:8443/" + "a".repeat(8171);
    expect(normalizeUrl("https://" + hinted)).toMatchObject({ ok: true, href: expect.stringMatching(/^.{8192}$/) });
    expect(normalizeUrl(hinted)).toEqual({ ok: false, error: expect.stringContaining("include the scheme for a host name without a dot") });
    expect(normalizeUrl(hinted + "a")).toEqual({ ok: false, error: "URL exceeds 8192 characters in its encoded form." });
    expect(normalizeUrl("staging:8443/" + "é".repeat(1361))).toEqual({ ok: false, error: expect.stringContaining("include the scheme for a host name without a dot") });
    expect(normalizeUrl("staging:8443/" + "é".repeat(1362))).toEqual({ ok: false, error: "URL exceeds 8192 characters in its encoded form." });
    expect(normalizeUrl("staging:99999/" + "a".repeat(9000))).toMatchObject({ ok: false, error: expect.stringMatching(/^Invalid URL\. /) });
    // Length is not the reason to give for a target that would be refused at any length.
    expect(normalizeUrl("ftp://example.com/" + "a".repeat(9000))).toMatchObject({ ok: false, error: expect.stringMatching(/^Invalid URL/) });
    expect(normalizeUrl(`https://${"a".repeat(64)}.example.com/` + "a".repeat(9000))).toMatchObject({ ok: false, error: expect.stringMatching(/^Invalid URL/) });
    expect(normalizeUrl("https://user:secret@example.com/" + "a".repeat(9000)))
      .toEqual({ ok: false, error: "Invalid URL. Provide an HTTP or HTTPS address without credentials." });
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
  it("declines a redirect target longer than a requestable URL as too long, not as invalid", () => {
    const base = "https://example.com/page";
    const longest = "https://example.com/" + "a".repeat(8172);
    expect(longest).toHaveLength(8192);
    expect(resolveRedirectUrl(longest, base)).toEqual({ ok: true, url: longest });
    expect(resolveRedirectUrl("/" + "a".repeat(8173), base)).toEqual({ ok: false, error: "Redirect URL too long", tooLong: true });
  });

  it.each([
    ["another scheme", "ftp://example.com/"],
    ["a scheme that is not fetched", "mailto:a@example.com?subject="],
    ["credentials", "https://user:pass@example.com/"],
    ["a host label too long for DNS", "https://" + "a".repeat(64) + ".example.com/"],
    ["a host label too long once encoded", "https://" + "\u00fc".repeat(58) + ".example.com/"],
  ])("rejects an over-long redirect target with %s as invalid", (_label, target) => {
    expect(resolveRedirectUrl(target, "https://example.com/page")).toEqual({ ok: false, error: "Invalid redirect URL" });
    expect(resolveRedirectUrl(target + "a".repeat(8192), "https://example.com/page")).toEqual({ ok: false, error: "Invalid redirect URL" });
  });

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

  it("discards a host label that outgrows a DNS label once encoded", () => {
    // 57 and 58 of this letter encode to labels of 63 and 64 characters.
    const host = (letters: number) => `https://${"\u00fc".repeat(letters)}.example.com/`;
    expect(parseReference(host(57))?.hostname.split(".")[0]).toHaveLength(63);
    expect(parseReference(host(58))).toBeNull();
  });

  it("discards a requestable reference longer than 8192 characters once normalized", () => {
    const longest = "https://example.com/" + "a".repeat(8172);
    expect(parseReference(longest)?.href).toHaveLength(8192);
    expect(parseReference(longest + "a")).toBeNull();
    // Percent-encoding counts: the normalized form is what is requested and recorded.
    expect(parseReference("/" + "\u4e2d".repeat(900), "https://example.com")?.href).toHaveLength(8120);
    expect(parseReference("/" + "\u4e2d".repeat(1000), "https://example.com")).toBeNull();
  });

  it.each(["ws:", "wss:", "ftp:", "file:"])("applies the length bound to a %s reference", scheme => {
    const start = scheme + "//example.com/";
    expect(parseReference(start + "a".repeat(8192 - start.length))?.href).toHaveLength(8192);
    expect(parseReference(start + "a".repeat(8193 - start.length))).toBeNull();
  });

  it("keeps a long reference in a scheme that is never requested", () => {
    expect(parseReference("data:text/plain," + "a".repeat(10_000))?.protocol).toBe("data:");
    expect(parseReference("mailto:" + "a".repeat(10_000) + "@example.com")?.protocol).toBe("mailto:");
  });
});

describe("documentBase", () => {
  const page = "https://example.com/en/";
  afterEach(() => { vi.restoreAllMocks(); });
  it("resolves a base href against the document URL", () => {
    expect(documentBase("/docs/", page)).toBe("https://example.com/docs/");
    expect(documentBase("https://cdn.example.com/a/", page)).toBe("https://cdn.example.com/a/");
    expect(documentBase("/docs/", "http://example.com/en/")).toBe("http://example.com/docs/");
  });
  it("leaves the document URL in place when the href does not parse", () => {
    expect(documentBase("http://[x", page)).toBe(page);
    expect(documentBase("/docs/")).toBeUndefined();
  });
  it("gives no base when the href parses but is one the scan will not use", () => {
    expect(documentBase("/" + "p".repeat(8192) + "/", page)).toBeNull();
    expect(documentBase(`https://${"a".repeat(64)}.example.com/`, page)).toBeNull();
  });
  it.each(["ftp://example.com/dir/", "data:text/plain,x", "mailto:a@example.com", "app://host/dir/"])(
    "gives no base for %s, under which no link is an http(s) link", href => {
      expect(documentBase(href, page)).toBeNull();
    });
  it("keeps a base that is too long only in the fragment or query no link inherits", () => {
    const long = "a".repeat(9000);
    const via = (base: string, href: string) => { const b = documentBase(base, page); return b ? parseReference(href, b)?.href ?? null : b; };
    // No reference inherits the fragment.
    expect(documentBase("/legal/#" + long, page)).toBe("https://example.com/legal/");
    expect(documentBase("/legal/?v=1#" + long, page)).toBe("https://example.com/legal/?v=1");
    // Only an empty or fragment-only reference inherits the query, and under the full base that one is too long too.
    const queried = "/legal/index?q=" + long;
    expect(via(queried, "terms")).toBe("https://example.com/legal/terms");
    expect(via(queried, "../docs")).toBe("https://example.com/docs");
    expect(via(queried, "/terms")).toBe("https://example.com/terms");
    expect(via(queried, "//cdn.example.com/x")).toBe("https://cdn.example.com/x");
    expect(via(queried, "?page=2")).toBe("https://example.com/legal/index?page=2");
    expect(via(queried, "#top")).toBeNull();
    expect(via(queried + "#" + long, "terms")).toBe("https://example.com/legal/terms");
    // Credentials in a base are inherited like the rest of its authority.
    expect(via("https://user:pw@example.com/a/?q=" + long, "b")).toBe("https://user:pw@example.com/a/b");
    // The base is cut, not carried whole: each link resolved under it would read its length again.
    expect(documentBase("/legal/index?q=" + "a".repeat(5_000_000), page)).toHaveLength(8193);
    expect(documentBase(`/legal/index?q=${long}#${long}`, page)).toBe("https://example.com/legal/index?q=" + "a".repeat(8193 - 34));
  });
  it("counts a base as too long by its path, not by the query after it", () => {
    // 8,192 characters to the end of the path: the longest base there is.
    const filled = "https://example.com/" + "p".repeat(8171) + "/";
    expect(filled).toHaveLength(8192);
    for (const tail of ["?", "?q", "?q=" + "a".repeat(9000), "#f", "?q#f"]) {
      const base = documentBase(filled + tail, page);
      for (const reference of ["/x", "../x", "x", "?y", "#f", "//other.example/x", "", " "]) {
        const full = URL.parse(reference, filled + tail);
        const expected = full && full.href.length <= 8192 ? full.href : null;
        expect(parseReference(reference, base as string)?.href ?? null, `${reference} under ${tail.slice(0, 5)}`).toBe(expected);
      }
    }
    expect(documentBase(filled + "?q=" + "a".repeat(9000), page)).toBe(filled + "?q");
    // One character more of path and there is no base, with or without a query.
    expect(documentBase("https://example.com/" + "p".repeat(8172) + "/?q", page)).toBeNull();
    expect(documentBase("https://example.com/" + "p".repeat(8172) + "/#f", page)).toBeNull();
  });
  it.each([["a fragment", "#"], ["a query", "?q="], ["a query and a fragment", "?q=1#"]])(
    "resolves every kind of reference under a base made too long by %s as under the base itself", (_, tail) => {
      for (const length of [8150, 8192, 9000, 200_000]) {
        const href = "https://example.com/dir/file" + tail + "a".repeat(length);
        const base = documentBase(href, page);
        expect(typeof base).toBe("string");
        for (const reference of ["x", "./x", "../x", "../../x", "/x", "//other.example/x", "?y=1", "#f", "x?y#f", "x/", "https://abs.example/x", ".", "", " "]) {
          const full = URL.parse(reference, href);
          const expected = full && full.href.length <= 8192 ? full.href : null;
          expect(parseReference(reference, base as string)?.href ?? null, `${reference} under ${tail} + ${length}`).toBe(expected);
        }
      }
    });
  it("does not parse a host too long to be one", () => {
    // Converting a long internationalized host takes seconds, and the answer is already known.
    const parse = vi.spyOn(URL, "parse");
    const canParse = vi.spyOn(URL, "canParse");
    expect(documentBase(`https://${"\u4e2d".repeat(100_000)}/`, page)).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    expect(canParse).not.toHaveBeenCalled();
  });
});

describe("sameSiteOrigin", () => {
  const same = (url: string, base: string) => sameSiteOrigin(new URL(url), new URL(base));

  it.each([
    ["https://example.com/a", "https://example.com"],
    ["https://www.example.com/a", "https://example.com"],
    ["https://example.com/a", "https://www.example.com"],
    ["https://example.com/a", "http://example.com"],
    ["https://www.example.com/a", "http://example.com"],
    ["http://localhost:3000/a", "http://localhost:3000"],
    ["https://example.com:8443/a", "http://example.com:8443"],
  ])("accepts %s for a scan of %s", (url, base) => {
    expect(same(url, base)).toBe(true);
  });

  it.each([
    ["http://example.com/a", "https://example.com", "scheme downgrade"],
    ["https://docs.example.com/a", "https://example.com", "other subdomain"],
    ["https://example.org/a", "https://example.com", "unrelated host"],
    ["https://example.com.evil.test/a", "https://example.com", "suffix lookalike"],
    ["https://wwwexample.com/a", "https://example.com", "www without a dot"],
    ["https://www.www.example.com/a", "https://example.com", "two www labels"],
    ["https://example.com:8443/a", "https://example.com", "different port"],
    ["https://example.com:8443/a", "http://example.com", "upgrade to another port"],
    ["ftp://example.com/a", "https://example.com", "non-HTTP scheme"],
    ["ftp://example.com/a", "http://example.com", "non-HTTP scheme on an HTTP scan"],
  ])("rejects %s for a scan of %s (%s)", (url, base) => {
    expect(same(url, base)).toBe(false);
  });
});

describe("effectiveOrigin", () => {
  it("is the scan origin when no homepage URL was observed", () => {
    expect(effectiveOrigin("https://example.com", undefined)).toBe("https://example.com");
  });

  it("follows a homepage redirect to the same site's canonical origin", () => {
    expect(effectiveOrigin("https://example.com", "https://www.example.com/en/?ref=1")).toBe("https://www.example.com");
    expect(effectiveOrigin("http://www.example.com", "https://example.com/")).toBe("https://example.com");
  });

  it("stays on the scan origin when the homepage redirects elsewhere", () => {
    expect(effectiveOrigin("https://example.com", "https://login.example.net/")).toBe("https://example.com");
    expect(effectiveOrigin("https://example.com", "http://example.com/")).toBe("https://example.com");
    expect(effectiveOrigin("https://example.com", "not a url")).toBe("https://example.com");
  });
});
