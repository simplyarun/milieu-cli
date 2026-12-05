import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec } from "../schema/oas-types.js";
import { collectOperations, unreadPathItemCount } from "../schema/oas-types.js";

export function checkAuthClarity(spec: ParsedOpenApiSpec | undefined): Check {
  const id = "context_auth_clarity";
  const label = "Auth Clarity";
  if (!spec) {
    return { id, label, status: "fail", detail: "No spec available — agents cannot discover how to authenticate without documented security schemes", data: { schemesCount: 0, withDescription: 0, securityApplied: false } };
  }
  const schemes = (spec.swagger === "2.0" ? spec.securityDefinitions : spec.components?.securitySchemes ?? spec.securityDefinitions) ?? {};
  const entries = Object.entries(schemes).filter(([, s]) => s && typeof s === "object" && !Array.isArray(s));
  const schemesCount = entries.length;
  if (schemesCount === 0) {
    return { id, label, status: "fail", detail: "No security schemes defined in spec", data: { schemesCount: 0, withDescription: 0, securityApplied: false } };
  }
  const withDescription = entries.filter(([, s]) => typeof s.description === "string" && s.description.trim() !== "").length;
  const namesScheme = (requirements: unknown) => Array.isArray(requirements) && requirements.some(
    requirement => requirement && typeof requirement === "object" && Object.keys(requirement).some(name => Object.hasOwn(schemes, name)),
  );
  const ops = collectOperations(spec);
  const unreadPaths = unreadPathItemCount(spec);
  const globallyApplied = namesScheme(spec.security);
  const securityApplied = ops.some(([, , op]) => op.security === undefined ? globallyApplied : namesScheme(op.security)) ||
    (!ops.length && !unreadPaths && globallyApplied);
  if (!securityApplied && unreadPaths) {
    return { id, label, status: "error", detail: "An unreadable OpenAPI Path Item prevents checking where security schemes are applied",
      data: { schemesCount, withDescription, securityApplied: null } };
  }
  if (securityApplied && withDescription === schemesCount) {
    return { id, label, status: "pass", detail: `${schemesCount} auth schemes defined, all with descriptions, security applied`, data: { schemesCount, withDescription, securityApplied } };
  }
  if (securityApplied && withDescription < schemesCount) {
    return { id, label, status: "partial", detail: `${schemesCount} auth schemes defined but ${schemesCount - withDescription} lack descriptions`, data: { schemesCount, withDescription, securityApplied } };
  }
  return { id, label, status: "partial", detail: `${schemesCount} auth schemes defined but security not applied to operations`, data: { schemesCount, withDescription, securityApplied: false } };
}
