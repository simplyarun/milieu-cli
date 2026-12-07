import { terminalText } from "./terminal-text.js";
import { isRecord } from "../utils/record.js";

export function oauthObservationLines(check: { id: string; data?: Record<string, unknown> }): string[] {
  if (check.id !== "context_auth_legibility" || !check.data?.oauth) return [];
  const observation = check.data.oauth;
  if (!isRecord(observation) || typeof observation.verification !== "string") return [];
  const status: Record<string, string> = {
    verified: "Matched protected resource and issuer metadata.",
    external: "External metadata link. Verification is pending on that origin.",
    invalid_binding: "Verify that the metadata resource and issuer exactly identify the advertised locations.",
    unavailable: "Repeat the scan after the metadata document is available as complete HTTP 200 JSON.",
  };
  if (!Object.hasOwn(status, observation.verification)) return [];
  const location = (field: string, queryFlag?: string) => {
    const path = observation[field];
    if (observation[field + "Omitted"] === true) return "(URL exceeds display limit)";
    if (typeof path === "string") return path + (queryFlag && observation[queryFlag] ? " (query omitted)" : "");
  };
  const resource = location("resourceMetadata", "resourceMetadataHasQuery");
  if (!resource) return [];
  const rows = ["Advertised resource metadata: " + resource, status[observation.verification]];
  const issuer = location("issuer");
  const registration = location("registrationEndpoint", "registrationHasQuery");
  const device = location("deviceAuthorizationEndpoint", "deviceAuthorizationHasQuery");
  if (issuer) rows.push("Advertised issuer: " + issuer);
  if (registration) rows.push("Advertised registration endpoint: " + registration);
  if (device) rows.push("Advertised device authorization endpoint: " + device);
  return rows.map(terminalText);
}
