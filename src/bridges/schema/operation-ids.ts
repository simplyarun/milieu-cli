import type { SchemaWorkBudget } from "./schema-sources.js";
import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec } from "./oas-types.js";
import { collectOperations } from "./oas-types.js";

export function checkOperationIds(spec: ParsedOpenApiSpec | undefined, ops = collectOperations(spec), budget?: SchemaWorkBudget): Check {
  budget?.charge(ops.length);
  const id = "schema_operation_ids";
  const label = "Operation IDs";
  const total = ops.length;
  if (total === 0) {
    return { id, label, status: "fail", detail: "No operations found in spec", data: { total: 0, missing: 0 } };
  }
  const counts = new Map<string, number>();
  let missing = 0;
  for (const [, , { operationId }] of ops) {
    if (typeof operationId !== "string" || !operationId.trim()) missing++;
    else counts.set(operationId, (counts.get(operationId) ?? 0) + 1);
  }
  let unique = 0;
  let duplicateIdsTotal = 0;
  const duplicateIds: string[] = [];
  for (const [name, count] of counts) {
    if (count === 1) unique++;
    else {
      duplicateIdsTotal++;
      if (duplicateIds.length < 20 && name.length <= 160) duplicateIds.push(name);
    }
  }
  if (unique === total) return { id, label, status: "pass", detail: `All ${total} operations have a unique operationId`, data: { total, missing } };
  const shared = total - unique - missing;
  const reasons = [missing && `${missing} missing`, shared && `${shared} share an id`].filter(Boolean).join(", ");
  const status = unique >= Math.ceil(total * 0.8) ? "partial" : "fail";
  const data = { total, missing, ...(shared > 0 && { shared, duplicateIds, duplicateIdsTotal }),
    ...(duplicateIds.length < duplicateIdsTotal && { duplicateIdsTruncated: true }) };
  return { id, label, status, detail: `${unique} of ${total} operations have a unique operationId (${reasons})`,
    data };
}
