import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec } from "./oas-types.js";
import { collectOperations } from "./oas-types.js";
import { responseSchemas, type SchemaWorkBudget } from "./schema-sources.js";

export function checkErrorSchemas(spec: ParsedOpenApiSpec | undefined, ops = collectOperations(spec), budget?: SchemaWorkBudget): Check {
  budget?.charge(ops.length);
  const id = "schema_error_responses";
  const label = "Error Response Schemas";
  let total4xx = 0;
  let totalDefault = 0;
  let withSchema = 0;
  let defaultWithSchema = 0;
  for (const [, , op] of ops) {
    if (!op.responses) continue;
    const responseCodes = Object.keys(op.responses);
    budget?.charge(responseCodes.length);
    const explicit = responseCodes.filter(code => /^4(?:\d{2}|XX)$/i.test(code));
    const codes = explicit.length ? explicit : Object.hasOwn(op.responses, "default") ? ["default"] : [];
    for (const code of codes) {
      if (code === "default") totalDefault++;
      else total4xx++;
      const schemas = responseSchemas(spec, op.responses[code], budget);
      if (schemas.some(schema => schema !== undefined)) {
        withSchema++;
        if (code === "default") defaultWithSchema++;
      } else if (schemas.includes(undefined)) {
        return { id, label, status: "error", detail: "A referenced error response or body schema could not be inspected" };
      }
    }
  }
  const total = total4xx + totalDefault;
  const data = { total4xx, withSchema, ...(totalDefault > 0 && { totalDefault, defaultWithSchema }) };
  if (!total) return { id, label, status: "fail", detail: "No 4xx or default error responses defined in spec", data };
  if (withSchema === total) return { id, label, status: "pass", detail: `All ${total} error responses have body schemas`, data };
  if (withSchema) return { id, label, status: "partial", detail: `${withSchema} of ${total} error responses have body schemas`, data };
  return { id, label, status: "fail", detail: `None of ${total} error responses have body schemas`, data };
}
