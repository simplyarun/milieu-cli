import { linkedRegistry, REGISTRY_PATTERNS } from "../../utils/package-registry.js";
import { parseReference } from "../../utils/url.js";
import { isHtmlMediaType, mediaType } from "../../utils/http-types.js";
import type { Check, HttpSuccess } from "../../core/types.js";
import { classifyDoc, htmlLinks, sourceDocument, isMarkdownSource, urlSample, type DiscoverySource, type PublishedSources } from "./published-routes.js";

export { linkedRegistry } from "../../utils/package-registry.js";

interface PageInputs {
  homepage?: HttpSuccess;
  docs?: PublishedSources;
}

function collectPackageLinks(sources: DiscoverySource[], inputs?: PageInputs) {
  const links = new Set<string>();
  const pages = new Set<string>();
  const linkedRegistries = new Set<string>();
  let complete = Boolean(inputs?.homepage && inputs.docs);
  function collect(urls: URL[]) {
    for (const url of urls) {
      const registry = linkedRegistry(url);
      if (!registry) continue;
      linkedRegistries.add(registry);
      links.add(url.origin + url.pathname);
    }
  }
  function inspect(response: HttpSuccess, knownLinks?: URL[]) {
    const url = new URL(response.url);
    if (url.username || url.password || url.search) { complete = false; return; }
    const contentType = mediaType(response.headers);
    if (!isHtmlMediaType(contentType)) { complete = false; return; }
    if (response.bodyIncomplete || response.status === 206 || response.headers["content-range"]) complete = false;
    const source = url.origin + url.pathname;
    if (!pages.has(source)) collect(knownLinks ?? htmlLinks(response.body, url.href));
    pages.add(source);
  }
  if (inputs) {
    if (inputs.homepage) inspect(inputs.homepage, inputs.docs?.homeLinks);
    // A registry link could be among the links an inventory left out.
    if (inputs.docs?.homeDocument?.linksCut) complete = false;
    for (const doc of inputs.docs?.docs ?? []) {
      const state = doc.state ?? classifyDoc(doc, inputs.homepage?.url, inputs.homepage?.body);
      if (state === "verified" && doc.response.ok) inspect(doc.response, doc.document?.links);
      if (state === "incomplete" || state === "unverified" || (state === "verified" && doc.document?.linksCut)) complete = false;
    }
  } else {
    // Standalone callers may have only the page body. Absolute hrefs still have a destination.
    for (const source of sources) {
      if (!isMarkdownSource(source)) collect(sourceDocument(source).links);
    }
  }
  const packageLinks = urlSample("packageLinks", [...links].sort());
  // milieu diff reads an incomplete inventory as inconclusive, which a cut sample is.
  const evidence = { ...packageLinks, packageLinkPages: [...pages].sort(),
    packageLinksComplete: complete && packageLinks.packageLinksTruncated !== true };
  return { evidence, linkedRegistries };
}

/**
 * Detect SDK/package references across multiple content sources.
 *
 * Scans for package registry URLs (npmjs.com, pypi.org, etc.) and
 * install commands (npm install, pip install, etc.). Returns deduplicated
 * list of detected registries with source attribution.
 *
 * Pure function -- no HTTP calls.
 */
export function checkSdkReferences(sources: DiscoverySource[], inputs?: PageInputs): Check {
  const id = "sdk_references";
  const label = "SDK/Package References";

  const detected: string[] = [];
  const detectedSources: string[] = [];
  const { evidence, linkedRegistries } = collectPackageLinks(sources, inputs);

  for (const source of sources) {
    const doc = isMarkdownSource(source) ? undefined : sourceDocument(source);
    const visible = doc?.text ?? source.content;
    const references = new Set(doc?.links.map(linkedRegistry));
    for (const [raw] of visible.matchAll(/https?:\/\/[^\s<>"'`)\]]+/gi)) {
      const url = parseReference(raw);
      if (url) references.add(linkedRegistry(url));
    }
    for (const registry of REGISTRY_PATTERNS) {
      if (references.has(registry.name) || registry.installPattern?.test(visible)) {
        if (!detected.includes(registry.name)) detected.push(registry.name);
        if (!detectedSources.includes(source.source)) detectedSources.push(source.source);
      }
    }
  }

  for (const registry of linkedRegistries) {
    if (!detected.includes(registry)) detected.push(registry);
  }
  if (detected.length === 0) {
    return {
      id,
      label,
      status: "fail",
      detail: "No SDK/package references found", data: evidence,
    };
  }

  const sourceAttr =
    detectedSources.length > 0 ? ` in ${detectedSources.join(", ")}` : "";

  return {
    id,
    label,
    status: "pass",
    detail: `SDK references detected${sourceAttr}: ${detected.join(", ")}`,
    data: { registries: detected, sources: detectedSources, ...evidence },
  };
}
