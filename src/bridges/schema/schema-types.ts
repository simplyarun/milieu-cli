import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec, OasSchema } from "./oas-types.js";
import { collectOperations } from "./oas-types.js";
import { declaresType, inspectRequests, responseSchemas, type SchemaWorkBudget } from "./schema-sources.js";

export function checkSchemaTypes(spec: ParsedOpenApiSpec | undefined, requests = inspectRequests(spec, collectOperations(spec)), budget?: SchemaWorkBudget): Check {
  budget?.charge(requests.length);
  const id = "schema_types_defined";
  const label = "Schema Types";
  const schemas: (OasSchema | undefined)[] = [];
  for (const { op, schemas: request } of requests) {
    for (const schema of request) schemas.push(schema);
    if (op.responses) {
      const responses = Object.entries(op.responses);
      budget?.charge(responses.length);
      for (const [code, resp] of responses) {
        if (!code.startsWith("2")) continue;
        for (const schema of responseSchemas(spec, resp, budget)) schemas.push(schema);
      }
    }
  }
  const total = schemas.length;
  if (schemas.includes(undefined)) return { id, label, status: "error", detail: "A request or successful response schema could not be inspected" };
  if (total === 0) return { id, label, status: "fail", detail: "No request/response schemas found in spec", data: { total: 0, untyped: 0 } };
  const declared = schemas.map(schema => declaresType(spec, schema, budget));
  if (declared.includes(undefined)) return { id, label, status: "error", detail: "A schema type could not be inspected due to schema composition" };
  const typed = declared.filter(Boolean).length;
  const untyped = total - typed;
  if (typed === total) return { id, label, status: "pass", detail: `All ${total} schemas declare a type`, data: { total, untyped: 0 } };
  if (typed >= Math.ceil(total * 0.8)) return { id, label, status: "partial", detail: `${typed} of ${total} schemas declare a type (${untyped} untyped)`, data: { total, untyped } };
  return { id, label, status: "fail", detail: `Only ${typed} of ${total} schemas declare a type (${untyped} untyped)`, data: { total, untyped } };
}
