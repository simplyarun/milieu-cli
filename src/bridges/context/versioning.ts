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
  for (const path of paths) {
    if (path.startsWith("/") && !path.startsWith("//") && /\/v\d+(?:[.-]\d+)*(?:\/|$)/i.test(path)) {
      return { id, label, status: "pass", detail: `Path-based versioning detected: ${path}`, data: { signal: "path", value: path } };
    }
  }
  for (const header of VERSION_HEADERS) {
    const value = contextProbeHeaders[header];
    if (value?.trim()) return { id, label, status: "pass", detail: `Version header found: ${header}: ${value}`, data: { signal: "header", value: `${header}: ${value}` } };
  }
  const specVersion = spec?.info?.version;
  if (typeof specVersion === "string" && specVersion.trim() !== "") {
    return { id, label, status: "partial", detail: `Spec info.version found: ${specVersion}`, data: { signal: "spec_info", value: specVersion } };
  }
  return { id, label, status: "fail", detail: "No versioning signal found", data: { signal: null, value: null } };
}
