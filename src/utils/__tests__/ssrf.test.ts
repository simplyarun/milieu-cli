import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Response as MockResponse } from "undici";
import { isPrivateIp, isNonPublicIp, validateDns, type DnsCache } from "../ssrf.js";

// Mock node:dns/promises for validateDns tests
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(),
  },
}));

vi.mock("undici", async importOriginal => ({
  ...await importOriginal<typeof import("undici")>(), fetch: vi.fn(),
}));

describe("isPrivateIp", () => {
  // --- IPv4 RFC 1918: 10.0.0.0/8 ---
  it("returns true for 10.0.0.1 (RFC 1918)", () => {
    expect(isPrivateIp("10.0.0.1")).toBe(true);
  });

  it("returns true for 10.255.255.255 (10/8 boundary)", () => {
    expect(isPrivateIp("10.255.255.255")).toBe(true);
  });

  // --- IPv4 RFC 1918: 172.16.0.0/12 ---
  it("returns true for 172.16.0.1 (RFC 1918)", () => {
    expect(isPrivateIp("172.16.0.1")).toBe(true);
  });

  it("returns true for 172.31.255.255 (172.16/12 boundary)", () => {
    expect(isPrivateIp("172.31.255.255")).toBe(true);
  });

  it("returns false for 172.15.255.255 (just below range)", () => {
    expect(isPrivateIp("172.15.255.255")).toBe(false);
  });

  it("returns false for 172.32.0.0 (just above range)", () => {
    expect(isPrivateIp("172.32.0.0")).toBe(false);
  });

  // --- IPv4 RFC 1918: 192.168.0.0/16 ---
  it("returns true for 192.168.0.1 (RFC 1918)", () => {
    expect(isPrivateIp("192.168.0.1")).toBe(true);
  });

  it("returns true for 192.168.255.255 (192.168/16 boundary)", () => {
    expect(isPrivateIp("192.168.255.255")).toBe(true);
  });

  // --- IPv4 loopback: 127.0.0.0/8 ---
  it("returns true for 127.0.0.1 (loopback)", () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
  });

  it("returns true for 127.255.255.255 (127/8 boundary)", () => {
    expect(isPrivateIp("127.255.255.255")).toBe(true);
  });

  // --- IPv4: 0.0.0.0/8 ---
  it("returns true for 0.0.0.0", () => {
    expect(isPrivateIp("0.0.0.0")).toBe(true);
  });

  // --- IPv4 link-local: 169.254.0.0/16 ---
  it("returns true for 169.254.169.254 (AWS metadata / link-local)", () => {
    expect(isPrivateIp("169.254.169.254")).toBe(true);
  });

  it("returns true for 169.254.0.1 (link-local)", () => {
    expect(isPrivateIp("169.254.0.1")).toBe(true);
  });

  // --- IPv4 CGNAT: 100.64.0.0/10 ---
  it("returns true for 100.64.0.1 (CGNAT)", () => {
    expect(isPrivateIp("100.64.0.1")).toBe(true);
  });

  it("returns true for 100.127.255.255 (CGNAT boundary)", () => {
    expect(isPrivateIp("100.127.255.255")).toBe(true);
  });

  it("returns false for 100.63.255.255 (just below CGNAT)", () => {
    expect(isPrivateIp("100.63.255.255")).toBe(false);
  });

  it("returns false for 100.128.0.0 (just above CGNAT)", () => {
    expect(isPrivateIp("100.128.0.0")).toBe(false);
  });

  // --- IPv4 public ---
  it("returns false for 8.8.8.8 (public)", () => {
    expect(isPrivateIp("8.8.8.8")).toBe(false);
  });

  it("returns false for 1.1.1.1 (public)", () => {
    expect(isPrivateIp("1.1.1.1")).toBe(false);
  });

  // --- IPv6 loopback ---
  it("returns true for ::1 (IPv6 loopback)", () => {
    expect(isPrivateIp("::1")).toBe(true);
  });

  // --- IPv6 unspecified ---
  it("returns true for :: (IPv6 unspecified)", () => {
    expect(isPrivateIp("::")).toBe(true);
  });

  // --- IPv6 link-local ---
  it("returns true for fe80::1 (IPv6 link-local)", () => {
    expect(isPrivateIp("fe80::1")).toBe(true);
  });

  // --- IPv6 ULA ---
  it("returns true for fc00::1 (IPv6 ULA)", () => {
    expect(isPrivateIp("fc00::1")).toBe(true);
  });

  it("returns true for fd12::1 (IPv6 ULA)", () => {
    expect(isPrivateIp("fd12::1")).toBe(true);
  });

  // --- IPv4-mapped IPv6 ---
  it("returns true for ::ffff:10.0.0.1 (IPv4-mapped IPv6 private)", () => {
    expect(isPrivateIp("::ffff:10.0.0.1")).toBe(true);
  });

  it("returns true for ::ffff:127.0.0.1 (IPv4-mapped IPv6 loopback)", () => {
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
  });

  it("returns false for ::ffff:8.8.8.8 (IPv4-mapped IPv6 public)", () => {
    expect(isPrivateIp("::ffff:8.8.8.8")).toBe(false);
  });

  it.each([
    "0:0:0:0:0:0:0:1", "fe9f::1", "febf::1", "::ffff:a00:1",
    "0:0:0:0:0:ffff:7f00:1", "64:ff9b::7f00:1", "ff02::1",
    "224.0.0.1", "255.255.255.255",
  ])("blocks private and special-use address %s", (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it("permits a public IPv4 destination on a NAT64 network", () => {
    expect(isPrivateIp("64:ff9b::808:808")).toBe(false);
  });

  // --- IPv6 documentation / public ---
  it("returns false for 2001:db8::1 (documentation, not blocked)", () => {
    expect(isPrivateIp("2001:db8::1")).toBe(false);
  });

  it("returns false for 2607:f8b0:4004:800::200e (public IPv6)", () => {
    expect(isPrivateIp("2607:f8b0:4004:800::200e")).toBe(false);
  });

  // --- Invalid input ---
  it("returns false for non-IP string", () => {
    expect(isPrivateIp("not-an-ip")).toBe(false);
  });
});

// Each IPv4 range is checked bare and embedded in every IPv6 form that carries
// an IPv4 destination, so deleting one mapping or one range fails a row.
const blockedV4 = [
  "0.0.0.1", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254",
  "172.16.0.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "240.0.0.1",
  "255.255.255.255", "0.255.255.255", "239.255.255.255",
];
const v4Forms: Array<[string, (ip: string) => string]> = [
  ["IPv4", ip => ip],
  ["IPv4-mapped", ip => `::ffff:${ip}`],
  ["NAT64", ip => `64:ff9b::${ip}`],
  ["SIIT", ip => `::ffff:0:${ip}`],
];

describe("isPrivateIp block list", () => {
  for (const [form, embed] of v4Forms) {
    it.each(blockedV4)(`blocks ${form} form of %s`, ip => {
      expect(isPrivateIp(embed(ip))).toBe(true);
    });
  }

  it.each([
    ["IPv4-mapped hex", "::ffff:a9fe:a9fe"], ["NAT64 hex", "64:ff9b::a9fe:a9fe"],
    ["SIIT hex", "::ffff:0:a9fe:a9fe"], ["SIIT expanded", "0:0:0:0:ffff:0:a9fe:a9fe"],
    ["6to4", "2002:a9fe:a9fe::1"],
  ])("blocks cloud metadata 169.254.169.254 as %s", (_form, ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each([
    "::10.0.0.1", "64:ff9b:1::1", "64:ff9b:1:ffff::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:0:ffff:ffff:ffff:ffff:ffff:ffff", "2002::1", "2002:ffff:ffff::1", "fc00::1", "fdff::1", "fe80::1",
    "febf::1", "fec0::1", "feff::1", "ff00::1", "ff02::1",
    "2002:7f00:1::", "2002:c0a8:101::1", "::255.255.255.255", "::169.254.169.254", "ffff::1",
    "64:ff9b:1::a9fe:a9fe", "2001:0:a9fe:a9fe::1",
  ])("blocks IPv6 special-use address %s", ip => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each([
    "8.8.8.8", "1.1.1.1", "93.184.216.34", "100.63.255.255", "100.128.0.0", "198.17.255.255", "198.20.0.0",
    "223.255.255.255", "9.255.255.255", "11.0.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255", "169.255.0.0",
    "192.167.255.255", "192.169.0.0", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8", "::ffff:0:8.8.8.8", "2606:4700:4700::1111",
    "2001:4860:4860::8888", "2003::1", "64:ff9b::11.0.0.0", "::ffff:0:11.0.0.0",
  ])("allows public address %s", ip => {
    expect(isPrivateIp(ip)).toBe(false);
  });

  // Neighbours of blocked ranges under the current scan policy, so a range cannot silently widen.
  it.each(["2001:1::1", "fe7f::1"])("does not extend the block to neighbouring %s", ip => {
    expect(isPrivateIp(ip)).toBe(false);
  });
});

describe("isNonPublicIp", () => {
  it.each([
    "10.0.0.1", "169.254.169.254", "::ffff:127.0.0.1", "192.0.0.1", "192.0.2.1", "192.88.99.1", "198.51.100.1",
    "203.0.113.1", "2001:2::1", "2001:db8::1", "3fff::1", "3fff:fff::1", "100::1", "4000::1", "::2",
    "192.0.0.255", "192.0.2.255", "192.88.99.255", "198.51.100.255", "203.0.113.255", "2001:1ff::1", "2001:db8:ffff::1",
  ])("rejects non-public address %s", ip => {
    expect(isNonPublicIp(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001::1",
    "192.0.1.1", "192.0.3.1", "192.88.98.1", "198.51.101.1", "203.0.112.1", "2001:200::1", "2001:db9::1",
    "3fff:1000::1", "3000::1"])(
    "accepts public address %s", ip => {
      expect(isNonPublicIp(ip)).toBe(false);
    });

  it("treats a non-IP string as not blocked", () => {
    expect(isNonPublicIp("example.com")).toBe(false);
  });
});

describe("validateDns", () => {
  it("distinguishes a caller cancellation from DNS failure", async () => {
    const signal = AbortSignal.abort();
    expect(await validateDns("example.test", new Map(), { signal })).toMatchObject({ safe: false, reason: "cancelled" });
  });

  let mockLookup: ReturnType<typeof vi.fn>;
  let cache: DnsCache;

  beforeEach(async () => {
    vi.clearAllMocks();
    cache = new Map();
    const dnsModule = await import("node:dns/promises");
    mockLookup = dnsModule.default.lookup as ReturnType<typeof vi.fn>;
  });

  it("returns safe: false when DNS resolves to private IP", async () => {
    mockLookup.mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
    const result = await validateDns("evil.example.com", cache);
    expect(result.safe).toBe(false);
  });

  it("returns safe: true when DNS resolves to public IP", async () => {
    mockLookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    const result = await validateDns("example.com", cache);
    expect(result.safe).toBe(true);
    if (result.safe) {
      expect(result.addresses).toEqual(["8.8.8.8"]);
    }
  });

  it("returns safe: false when ANY resolved address is private (mixed)", async () => {
    mockLookup.mockResolvedValueOnce([
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    const result = await validateDns("sneaky.example.com", cache);
    expect(result.safe).toBe(false);
  });

  it("skips DNS for raw public IP address", async () => {
    const result = await validateDns("8.8.8.8", cache);
    expect(result.safe).toBe(true);
    if (result.safe) {
      expect(result.addresses).toEqual(["8.8.8.8"]);
    }
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it("skips DNS for raw private IP address and blocks it", async () => {
    const result = await validateDns("127.0.0.1", cache);
    expect(result.safe).toBe(false);
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it("validates bracketed IPv6 literals without DNS or cache overrides", async () => {
    cache.set("[::1]", ["8.8.8.8"]);
    expect((await validateDns("[::1]", cache)).safe).toBe(false);
    expect(await validateDns("[2606:4700:4700::1111]", cache)).toEqual({
      safe: true, addresses: ["2606:4700:4700::1111"],
    });
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it("shares a cold lookup across callers and preserves every validated address", async () => {
    const addresses = ["2606:4700:4700::1111", "8.8.8.8"];
    mockLookup.mockResolvedValueOnce(addresses.map(address => ({ address })));
    const results = await Promise.all([validateDns("example.org", cache), validateDns("example.org", cache)]);
    for (const result of results) expect(result).toEqual({ safe: true, addresses });
    expect(mockLookup).toHaveBeenCalledOnce();
    expect(cache.get("example.org")).toEqual(addresses);
  });

  it("validates a redirect destination before a second fetch", async () => {
    const { fetch } = await import("undici");
    const { httpGet } = await import("../http-client.js");
    mockLookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    vi.mocked(fetch).mockResolvedValueOnce(new MockResponse(null, {
      status: 302, headers: { location: "https://destination.example/docs" },
    }));
    expect(await httpGet("https://origin.example")).toMatchObject({ ok: false, error: { kind: "ssrf_blocked" } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  describe("redirects through the real client", () => {
    const secrets = { Authorization: "Bearer t", "Proxy-Authorization": "Basic p", Cookie: "s=1", Host: "origin.example" };
    const redirect = (location: string) => new MockResponse(null, { status: 302, headers: { location } });
    const sentHeaders = async (location: string) => {
      const fetchMock = vi.mocked((await import("undici")).fetch);
      fetchMock.mockResolvedValueOnce(redirect(location)).mockResolvedValueOnce(new MockResponse("ok"));
      const { httpGet } = await import("../http-client.js");
      const result = await httpGet("https://origin.example/start", { headers: { ...secrets, Accept: "text/html" } });
      expect(result.ok).toBe(true);
      return fetchMock.mock.calls.map(call => call[1]?.headers);
    };

    beforeEach(() => {
      mockLookup.mockReset();
      mockLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    });
    afterEach(() => { mockLookup.mockReset(); });

    it.each([
      ["only the port changes", "https://origin.example:8443/next"],
      ["only the scheme changes", "http://origin.example/next"],
      ["the host changes", "https://other.example/next"],
    ])("drops credentials when %s", async (_case, location) => {
      const [first, second] = await sentHeaders(location);
      expect(first).toMatchObject(secrets);
      expect(second).toEqual({ "User-Agent": expect.any(String), Accept: "text/html" });
    });

    it("drops credential headers whatever their case", async () => {
      const fetchMock = vi.mocked((await import("undici")).fetch);
      fetchMock.mockResolvedValueOnce(redirect("https://other.example/next")).mockResolvedValueOnce(new MockResponse("ok"));
      const { httpGet } = await import("../http-client.js");
      const headers = { authorization: "a", COOKIE: "c", "proxy-Authorization": "p", hOST: "h", Accept: "text/html" };
      await httpGet("https://origin.example/start", { headers });
      expect(fetchMock.mock.calls[1][1]?.headers).toEqual({ "User-Agent": expect.any(String), Accept: "text/html" });
    });

    it("keeps credentials on a same-origin redirect", async () => {
      const [, second] = await sentHeaders("/next");
      expect(second).toMatchObject({ ...secrets, Accept: "text/html" });
    });

    it("never sends credentials again once a redirect chain has left the origin", async () => {
      const fetchMock = vi.mocked((await import("undici")).fetch);
      fetchMock.mockResolvedValueOnce(redirect("/one")).mockResolvedValueOnce(redirect("/two"))
        .mockResolvedValueOnce(redirect("https://other.example/a"))
        .mockResolvedValueOnce(redirect("/b"))
        .mockResolvedValueOnce(redirect("https://origin.example/back"))
        .mockResolvedValueOnce(new MockResponse("ok"));
      const { httpGet } = await import("../http-client.js");
      const result = await httpGet("https://origin.example/start", { headers: { ...secrets, Accept: "text/html" } });
      expect(result.ok).toBe(true);
      const sent = fetchMock.mock.calls.map(call => call[1]?.headers);
      const stripped = { "User-Agent": expect.any(String), Accept: "text/html" };
      for (const headers of sent.slice(0, 3)) expect(headers).toMatchObject(secrets);
      expect(sent.slice(3)).toEqual([stripped, stripped, stripped]);
    });

    it("validates the destination of a later redirect, not only the first", async () => {
      const { fetch } = await import("undici");
      const { httpGet } = await import("../http-client.js");
      vi.mocked(fetch).mockResolvedValueOnce(redirect("https://other.example/a"))
        .mockResolvedValueOnce(redirect("http://169.254.169.254/latest/meta-data/"));
      expect(await httpGet("https://origin.example")).toMatchObject({ ok: false, error: { kind: "ssrf_blocked" } });
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["decimal IPv4", "http://2130706433/"],
      ["hex IPv4", "http://0x7f.0.0.1/"],
      ["IPv4-mapped IPv6", "http://[::ffff:127.0.0.1]/"],
      ["IPv4-mapped IPv6 hex", "http://[::ffff:7f00:1]/"],
      ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
      ["cloud metadata, decimal", "http://2852039166/"],
      ["cloud metadata, NAT64", "http://[64:ff9b::a9fe:a9fe]/"],
      ["cloud metadata, SIIT", "http://[::ffff:0:a9fe:a9fe]/"],
      ["cloud metadata, 6to4", "http://[2002:a9fe:a9fe::]/"],
      ["IPv6 loopback", "http://[::1]/"],
    ])("blocks a redirect to %s before a second fetch", async (_case, location) => {
      const { fetch } = await import("undici");
      const { httpGet } = await import("../http-client.js");
      vi.mocked(fetch).mockResolvedValueOnce(redirect(location));
      expect(await httpGet("https://origin.example")).toMatchObject({ ok: false, error: { kind: "ssrf_blocked" } });
      expect(fetch).toHaveBeenCalledOnce();
    });

    it.each(["http://user:pass@example.org/", "http://user@169.254.169.254/", "file:///etc/passwd", "gopher://example.org/"])(
      "rejects redirect %s before a second fetch", async location => {
        const { fetch } = await import("undici");
        const { httpGet } = await import("../http-client.js");
        vi.mocked(fetch).mockResolvedValueOnce(redirect(location));
        expect(await httpGet("https://origin.example")).toMatchObject({
          ok: false, error: { kind: "http_error", message: "Invalid redirect: Invalid redirect URL" },
        });
        expect(fetch).toHaveBeenCalledOnce();
      });
  });

  it("clears the DNS deadline after a successful lookup", async () => {
    vi.useFakeTimers();
    try {
      mockLookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
      await validateDns("example.org", cache);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses cache hit instead of calling dns.lookup", async () => {
    cache.set("cached.example.com", ["8.8.8.8"]);
    const result = await validateDns("cached.example.com", cache);
    expect(result.safe).toBe(true);
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it("re-validates cached addresses on every hit, under the caller's policy", async () => {
    cache.set("poisoned.example", ["10.0.0.1"]);
    cache.set("reserved.example", ["192.0.2.1"]);
    expect(await validateDns("poisoned.example", cache)).toMatchObject({ safe: false, reason: "ssrf_blocked" });
    expect((await validateDns("reserved.example", cache)).safe).toBe(true);
    expect(await validateDns("reserved.example", cache, { publicOnly: true })).toMatchObject({ safe: false, reason: "ssrf_blocked" });
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it("applies the public-only policy to a fresh lookup and rejects an empty answer", async () => {
    mockLookup.mockResolvedValueOnce([{ address: "192.0.2.1", family: 4 }]).mockResolvedValueOnce([]);
    expect(await validateDns("reserved.example", cache, { publicOnly: true })).toMatchObject({
      safe: false, reason: "ssrf_blocked",
    });
    expect(await validateDns("empty.example", cache)).toMatchObject({ safe: false, reason: "dns" });
    expect(cache.size).toBe(0);
  });

  it("caches resolved IP on successful lookup", async () => {
    mockLookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    await validateDns("example.com", cache);
    expect(cache.get("example.com")).toEqual(["93.184.216.34"]);
  });

  it("returns safe: false on DNS resolution failure", async () => {
    mockLookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    const result = await validateDns("nonexistent.example.com", cache);
    expect(result.safe).toBe(false);
    if (!result.safe) {
      expect(result.error).toMatch(/DNS resolution failed/);
    }
  });
});
