import type { Check } from "../../core/types.js";

function apiSummary(api: Check | undefined, contract?: Check, graphql?: Check): string | undefined {
  if (contract?.status === "pass") {
    return contract.data?.specType === "swagger" ? "API described in Swagger 2.0" : "API described in OpenAPI";
  }
  if (contract?.data?.registry === "apis.guru") return "OpenAPI listed in APIs.guru";
  if (contract?.data?.protected === true) return "API inferred from a protected spec path";
  if (graphql?.status === "pass") return "GraphQL schema inspected";
  if (graphql?.data?.protected === true) return "API inferred from a protected GraphQL path";
  if (graphql?.data?.introspectionEnabled === false) return "GraphQL introspection disabled";
  if (api?.status === "pass") return "API inferred from discovery signals";
  return undefined;
}

// A stored sample can omit links that were counted.
function recorded(sample: unknown[], total: unknown): boolean {
  return sample.length > 0 || typeof total === "number" && total > 0;
}

export function summarizeSeparation(checks: Check[], contract?: Check, graphql?: Check): string {
  const byId = new Map(checks.map(check => [check.id, check]));
  const parts: string[] = [];
  const api = apiSummary(byId.get("api_presence"), contract, graphql);
  if (api) parts.push(api);

  const docs = byId.get("developer_docs");
  if (docs?.data?.linkedAndFetched === true) {
    parts.push("Developer docs linked and fetched");
  } else {
    if (Array.isArray(docs?.data?.linkedUrls) && recorded(docs.data.linkedUrls, docs.data.linkedUrlsTotal)) parts.push("Developer docs linked");
    if (Array.isArray(docs?.data?.verifiedUrls)) {
      if (docs.data.verifiedUrls.length) parts.push("Developer docs verified");
      else if (Array.isArray(docs.data.observations) && docs.data.observations.some(o => o?.state === "homepage-fallback")) {
        parts.push("Docs path returned the homepage");
      }
    }
  }
  const sdk = byId.get("sdk_references");
  if (sdk?.status === "pass") {
    const links = sdk.data?.packageLinks;
    parts.push(Array.isArray(links) && recorded(links, sdk.data?.packageLinksTotal) ? "Package registry linked" : "SDK/package reference found");
  }
  const webhook = byId.get("webhook_support");
  if (webhook?.status === "pass") {
    const signals = webhook.data?.signals;
    if (Array.isArray(signals) && signals.some(s => s === "openapi webhooks" || s === "openapi callbacks")) {
      parts.push("Webhook declared in OpenAPI");
    } else if (Array.isArray(signals) && signals.includes("websub hub")) {
      parts.push("WebSub hub advertised");
    } else {
      parts.push("Webhook support inferred");
    }
  }
  if (docs?.status === "error") parts.push("Docs discovery incomplete");
  if (contract?.status === "error" && !api) parts.push("OpenAPI discovery incomplete");
  return parts.join(" · ") || "No integration evidence found in the checked sources";
}
