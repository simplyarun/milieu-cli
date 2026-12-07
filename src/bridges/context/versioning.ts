import { parseReference } from "../../utils/url.js";
import type { Check } from "../../core/types.js";
import { openApiServerUrl, type ParsedOpenApiSpec } from "../schema/oas-types.js";

const VERSION_HEADERS = ["x-api-version", "api-version", "x-version"];

export function checkVersioningSignal(spec: ParsedOpenApiSpec | undefined, contextProbeHeaders: Record<string, string>): Check {
  const id = "context_versioning_signal";
  const label = "Versioning Signal";
  const paths = Object.keys(spec?.paths ?? {});
  if (spec?.swagger === "2.0" && typeof spec.basePath === "string") paths.unshift(spec.basePath);
  if (Array.isArray(spec?.servers)) {
    for (const server of spec.servers) {
      const raw = openApiServerUrl(server);
      if (!raw) continue;
      const url = parseReference(raw, "https://example.invalid/");
      if (url) paths.push(url.pathname);
    }
  }
  // A clipped path or version is a different value. Keep the finding and omit an overlong value.
  const omitted = (signal: string, status: "pass" | "partial", source: string): Check =>
    ({ id, label, status, detail: `${source} (value exceeds display limit)`, data: { signal, value: null, valueOmitted: true } });
  let longPath = false;
  for (const path of paths) {
    if (path.startsWith("/") && !path.startsWith("//") && /\/v\d+(?:[.-]\d+)*(?:(?:alpha|beta|rc)\d*)?(?:\/|$)/i.test(path)) {
      // A shorter versioned path is reportable evidence for the same signal.
      if (path.length > 2048) { longPath = true; continue; }
      return { id, label, status: "pass", detail: `Path-based versioning detected: ${path}`, data: { signal: "path", value: path } };
    }
  }
  if (longPath) return omitted("path", "pass", "Path-based versioning detected");
  let longHeader = false;
  for (const header of VERSION_HEADERS) {
    const value = contextProbeHeaders[header];
    if (!value?.trim()) continue;
    const stored = `${header}: ${value}`;
    // As for paths: a header that fits is reportable evidence for the same signal.
    if (stored.length > 2048) { longHeader = true; continue; }
    return { id, label, status: "pass", detail: `Version header found: ${stored}`, data: { signal: "header", value: stored } };
  }
  if (longHeader) return omitted("header", "pass", "Version header found");
  const specVersion = spec?.info?.version;
  if (typeof specVersion === "string" && specVersion.trim() !== "") {
    if (specVersion.length > 2048) return omitted("spec_info", "partial", "Spec info.version found");
    return { id, label, status: "partial", detail: `Spec info.version found: ${specVersion}`, data: { signal: "spec_info", value: specVersion } };
  }
  return { id, label, status: "fail", detail: "No versioning signal found", data: { signal: null, value: null } };
}
