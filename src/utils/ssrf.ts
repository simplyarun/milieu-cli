import dns from "node:dns/promises";
import net from "node:net";

/** Scan-scoped DNS cache: hostname -> validated addresses */
export type DnsCache = Map<string, readonly string[]>;

/** SSRF validation result -- discriminated union */
export type SsrfResult =
  | { safe: true; addresses: readonly string[] }
  | { safe: false; reason: "dns" | "timeout" | "cancelled" | "ssrf_blocked"; error: string };

// BlockList compares address bytes. Its IPv4 rules also match IPv4-mapped
// IPv6 addresses in either dotted or hexadecimal notation.
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
  ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
  // The well-known NAT64 prefix embeds an IPv4 destination in the low 32 bits.
  blocked.addSubnet(`64:ff9b::${address}`, 96 + prefix, "ipv6");
  blocked.addSubnet(`::ffff:0:${address}`, 96 + prefix, "ipv6");
}
for (const [address, prefix] of [
  ["::", 96],           // Unspecified, loopback and IPv4-compatible addresses
  ["64:ff9b:1::", 48],  // Local-use NAT64 networks
  ["2001::", 32],       // Teredo
  ["2002::", 16],       // 6to4
  ["fc00::", 7],        // Unique local
  ["fe80::", 10],       // Link local
  ["fec0::", 10],       // Deprecated site local
  ["ff00::", 8],        // Multicast
] as const) {
  blocked.addSubnet(address, prefix, "ipv6");
}

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) return blocked.check(ip, "ipv4");
  if (!net.isIPv6(ip)) return false;
  return blocked.check(ip, "ipv6");
}

// Journeys accepts public unicast destinations only. Keep the scanner's
// historical address policy intact for existing scan callers.
const nonPublic = new net.BlockList();
for (const [address, prefix] of [
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["198.51.100.0", 24], ["203.0.113.0", 24],
] as const) nonPublic.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["3fff::", 20],
] as const) nonPublic.addSubnet(address, prefix, "ipv6");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

/** Stricter public-unicast rule used only by Journey case and DNS validation. */
export function isNonPublicIp(ip: string): boolean {
  if (!net.isIP(ip)) return false;
  const family = net.isIPv4(ip) ? "ipv4" : "ipv6";
  return isPrivateIp(ip) || nonPublic.check(ip, family) ||
    (family === "ipv6" && !globalV6.check(ip, "ipv6"));
}

function validateAddresses(addresses: readonly string[], publicOnly = false): SsrfResult {
  if (!addresses.length || addresses.some(ip => !net.isIP(ip))) {
    return { safe: false, reason: "dns", error: "DNS resolution failed: no valid addresses" };
  }
  if (addresses.some(publicOnly ? isNonPublicIp : isPrivateIp)) {
    return { safe: false, reason: "ssrf_blocked", error: "Hostname resolves to a restricted address" };
  }
  return { safe: true, addresses };
}

const pending = new WeakMap<DnsCache, Map<string, Promise<string[]>>>();

function resolveAddresses(hostname: string, cache: DnsCache): Promise<string[]> {
  let lookups = pending.get(cache);
  if (!lookups) {
    lookups = new Map();
    pending.set(cache, lookups);
  }
  const existing = lookups.get(hostname);
  if (existing) return existing;
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException("DNS lookup timed out", "TimeoutError")), 3000);
  });
  const lookup = Promise.race([dns.lookup(hostname, { all: true }), timeout])
    .then(records => records.map(record => record.address))
    .finally(() => {
      clearTimeout(timer);
      lookups.delete(hostname);
    });
  lookups.set(hostname, lookup);
  return lookup;
}

/** Validate all records for every caller, including cache hits with a stricter policy. */
export async function validateDns(
  hostname: string,
  cache: DnsCache,
  options?: { signal?: AbortSignal; publicOnly?: boolean },
): Promise<SsrfResult> {
  const signal = options?.signal;
  let abort: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    const literal = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    if (net.isIP(literal)) return validateAddresses([literal], options?.publicOnly);
    const cached = cache.get(hostname);
    if (cached) return validateAddresses(cached, options?.publicOnly);
    const lookup = resolveAddresses(hostname, cache);
    const addresses = signal ? await Promise.race([lookup, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]) : await lookup;
    const result = validateAddresses(addresses, options?.publicOnly);
    if (result.safe) cache.set(hostname, addresses);
    return result;
  } catch (error) {
    if (signal?.aborted && !(error instanceof DOMException && error.name === "TimeoutError")) {
      return { safe: false, reason: "cancelled", error: "DNS validation cancelled" };
    }
    const message = error instanceof Error ? error.message : String(error);
    const reason = error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "dns";
    return { safe: false, reason, error: `DNS resolution failed: ${message}` };
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
  }
}
