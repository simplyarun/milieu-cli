import { expect, it } from "vitest";
import { oauthObservationLines } from "../oauth-observations.js";

const id = "context_auth_legibility";
const resourceMetadata = "https://example.com/.well-known/resource";

it("renders verified endpoints with query omissions and sanitizes terminal controls", () => {
  const oauth = {
    verification: "verified", resourceMetadata, resourceMetadataHasQuery: true, issuer: "https://example.com/\nissuer",
    registrationEndpoint: "https://example.com/register", deviceAuthorizationEndpoint: "https://example.com/device", deviceAuthorizationHasQuery: true,
  };
  expect(oauthObservationLines({ id, data: { oauth } })).toEqual([
    "Advertised resource metadata: " + resourceMetadata + " (query omitted)", "Matched protected resource and issuer metadata.",
    "Advertised issuer: https://example.com/ issuer", "Advertised registration endpoint: https://example.com/register",
    "Advertised device authorization endpoint: https://example.com/device (query omitted)",
  ]);
});

it.each([
  ["external", "External metadata link."], ["invalid_binding", "Verify that the metadata resource"],
  ["unavailable", "Repeat the scan"],
])("explains %s verification using only available observations", (verification, prefix) => {
  const lines = oauthObservationLines({ id, data: { oauth: { resourceMetadata, verification } } });
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain(prefix);
});

it("ignores unrelated, malformed and unrecognized observations", () => {
  expect(oauthObservationLines({ id: "other", data: { oauth: { resourceMetadata, verification: "verified" } } })).toEqual([]);
  for (const oauth of [null, {}, "verified", { resourceMetadata, verification: "constructor" }]) {
    expect(oauthObservationLines({ id, data: { oauth } })).toEqual([]);
  }
});

it("renders omitted locations and keeps their verification result", () => {
  const oauth = { verification: "verified", resourceMetadataOmitted: true, issuerOmitted: true,
    registrationEndpointOmitted: true, deviceAuthorizationEndpointOmitted: true };
  expect(oauthObservationLines({ id, data: { oauth } })).toEqual([
    "Advertised resource metadata: (URL exceeds display limit)", "Matched protected resource and issuer metadata.",
    "Advertised issuer: (URL exceeds display limit)", "Advertised registration endpoint: (URL exceeds display limit)",
    "Advertised device authorization endpoint: (URL exceeds display limit)",
  ]);
});
