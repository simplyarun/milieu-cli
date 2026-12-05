import { terminalText } from "./terminal-text.js";

export function oauthObservationLines(check: { id: string; data?: Record<string, unknown> }): string[] {
  if (check.id !== "context_auth_legibility" || !check.data?.oauth) return [];
  const observation = check.data.oauth;
  if (typeof observation !== "object" || !("resourceMetadata" in observation) ||
      typeof observation.resourceMetadata !== "string" || !("verification" in observation) || typeof observation.verification !== "string") return [];
  const fields: Record<string, unknown> = { ...observation };
  const status: Record<string, string> = {
    verified: "Matched protected resource and issuer metadata.",
    external: "External metadata link. Verification is pending on that origin.",
    invalid_binding: "Verify that the metadata resource and issuer exactly identify the advertised locations.",
    unavailable: "Repeat the scan after the metadata document is available as complete HTTP 200 JSON.",
  };
  if (!Object.hasOwn(status, observation.verification)) return [];
  const location = (path: string, hasQuery?: unknown) => path + (hasQuery ? " (query omitted)" : "");
  const rows = ["Advertised resource metadata: " + location(observation.resourceMetadata, fields.resourceMetadataHasQuery), status[observation.verification] ?? "Unknown verification status."];
  if (typeof fields.issuer === "string") rows.push("Advertised issuer: " + fields.issuer);
  if (typeof fields.registrationEndpoint === "string") rows.push("Advertised registration endpoint: " + location(fields.registrationEndpoint, fields.registrationHasQuery));
  if (typeof fields.deviceAuthorizationEndpoint === "string") rows.push("Advertised device authorization endpoint: " + location(fields.deviceAuthorizationEndpoint, fields.deviceAuthorizationHasQuery));
  return rows.map(terminalText);
}
