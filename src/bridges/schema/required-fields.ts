import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec } from "./oas-types.js";
import { collectOperations } from "./oas-types.js";
import { inspectRequests, schemaForFields, type SchemaWorkBudget } from "./schema-sources.js";

export function checkRequiredFields(spec: ParsedOpenApiSpec | undefined, requests = inspectRequests(spec, collectOperations(spec)), budget?: SchemaWorkBudget): Check {
  budget?.charge(requests.length);
  const id = "schema_required_fields";
  const label = "Required Fields";
  let schemasWithProperties = 0;
  let withRequired = 0;
  for (const { schemas } of requests) {
    for (const raw of schemas) {
      const schema = schemaForFields(spec, raw, budget);
      if (!schema) return { id, label, status: "error", detail: "Could not inspect all request fields due to a reference or schema composition" };
      const fieldCount = Object.keys(schema.properties ?? {}).length;
      budget?.charge(fieldCount);
      if (fieldCount === 0) continue;
      schemasWithProperties++;
      if (Array.isArray(schema.required) && schema.required.length > 0) withRequired++;
    }
  }
  if (schemasWithProperties === 0) return { id, label, status: "error", detail: "No request body schemas with properties to evaluate", data: { schemasWithProperties: 0, withRequired: 0 } };
  if (withRequired === schemasWithProperties) return { id, label, status: "pass", detail: `All ${schemasWithProperties} request schemas declare required fields`, data: { schemasWithProperties, withRequired } };
  if (withRequired >= Math.ceil(schemasWithProperties * 0.5)) return { id, label, status: "partial", detail: `${withRequired} of ${schemasWithProperties} request schemas declare required fields`, data: { schemasWithProperties, withRequired } };
  return { id, label, status: "fail", detail: `Only ${withRequired} of ${schemasWithProperties} request schemas declare required fields`, data: { schemasWithProperties, withRequired } };
}
