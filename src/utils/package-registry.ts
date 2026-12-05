/** Registry detection pattern with URL and optional install command regex */
interface RegistryPattern {
  name: string;
  urlPattern: RegExp;
  installPattern?: RegExp;
}

/** Package registry patterns for SDK/package reference detection */
export const REGISTRY_PATTERNS: RegistryPattern[] = [
  {
    name: "npm",
    urlPattern: /npmjs\.com\/package\//i,
    installPattern: /\bnpm\s+install\s+\S/i,
  },
  {
    name: "npm (CDN)",
    urlPattern: /cdn\.jsdelivr\.net\/npm\/|unpkg\.com\//i,
  },
  {
    name: "PyPI",
    urlPattern: /pypi\.org\/project\//i,
    installPattern: /\bpip\s+install\s+\S/i,
  },
  {
    name: "Maven",
    urlPattern: /search\.maven\.org|mvnrepository\.com/i,
  },
  {
    name: "NuGet",
    urlPattern: /nuget\.org\/packages\//i,
    installPattern: /\bdotnet\s+add\s+package\s+\S/i,
  },
  {
    name: "Go",
    urlPattern: /pkg\.go\.dev\//i,
    installPattern: /\bgo[ \t]+get[ \t]+(?:[\w-]+\.)+[\w-]+\/[\w./-]+/,
  },
  {
    name: "RubyGems",
    urlPattern: /rubygems\.org\/gems\//i,
    installPattern: /\bgem\s+install\s+\S/i,
  },
  {
    name: "Packagist",
    urlPattern: /packagist\.org\/packages\//i,
    installPattern: /\bcomposer\s+require\s+\S/i,
  },
  {
    name: "Crates.io",
    urlPattern: /crates\.io\/crates\//i,
    installPattern: /\bcargo\s+add\s+\S/i,
  },
];

/** A target path on the actual registry host. Ordinary mentions keep their weaker, historical meaning. */
export function linkedRegistry(url: URL): string | undefined {
  if (url.username || url.password || !["https:", "http:"].includes(url.protocol)) return;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const candidate = host + url.pathname;
  for (const { name, urlPattern } of REGISTRY_PATTERNS) {
    const match = urlPattern.exec(candidate);
    if (!match || match.index !== 0 || match[0].split("/")[0].toLowerCase() !== host) continue;
    if (name === "Maven" && !/^\/artifact\/[^/]+\/[^/]+/.test(url.pathname)) continue;
    if (name === "Packagist" && !/^\/packages\/[^/]+\/[^/]+/i.test(url.pathname)) continue;
    if (name === "npm" && /^\/package\/@[^/]+\/?$/i.test(url.pathname)) continue;
    if (name === "Go" && /^\/(search|about|license-policy)(\/|$)/i.test(url.pathname)) continue;
    if (!candidate.slice(match[0].length).replace(/^\/+/, "")) continue;
    return name;
  }
}
