import { scoreChecks } from "../../core/scoring.js";
import type { BridgeResult, Check, ScanContext } from "../../core/types.js";
import { collectOperations, unreadPathItemCount } from "./oas-types.js";
import { inspectRequests, SchemaWorkBudget, SchemaWorkLimit } from "./schema-sources.js";
import { checkOperationIds } from "./operation-ids.js";
import { checkSchemaTypes } from "./schema-types.js";
import { checkErrorSchemas } from "./error-schemas.js";
import { checkRequiredFields } from "./required-fields.js";
import { checkDescriptions } from "./descriptions.js";

const NO_SPEC_MESSAGES: Record<string, string> = {
  schema_operation_ids: "No OpenAPI spec detected — without operation IDs, agents cannot map API capabilities to callable functions",
  schema_types_defined: "No OpenAPI spec detected — without typed schemas, agents cannot construct valid request payloads",
  schema_error_responses: "No OpenAPI spec detected — without error schemas, agents cannot programmatically handle API failures",
  schema_required_fields: "No OpenAPI spec detected — without required field markers, agents must guess which parameters are mandatory",
  schema_descriptions: "No OpenAPI spec detected — without field descriptions, agents lack the context to use parameters correctly",
};

const NO_SPEC_CHECKS: Array<{ id: string; label: string }> = [
  { id: "schema_operation_ids", label: "Operation IDs" },
  { id: "schema_types_defined", label: "Schema Types" },
  { id: "schema_error_responses", label: "Error Response Schemas" },
  { id: "schema_required_fields", label: "Required Fields" },
  { id: "schema_descriptions", label: "Field Descriptions" },
];

export async function runSchemaBridge(ctx: ScanContext, budget = new SchemaWorkBudget()): Promise<BridgeResult<4>> {
  const start = performance.now();
  const hasSpec = ctx.shared.openApiDetected === true && ctx.shared.openApiSpec != null;
  const spec = hasSpec ? ctx.shared.openApiSpec ?? undefined : undefined;

  if (!hasSpec && (ctx.shared.openApiDiscoveryIncomplete || ctx.shared.openApiDetected)) {
    const message = ctx.shared.openApiDiscoveryIncomplete
      ? "OpenAPI discovery was incomplete, so schema quality could not be measured."
      : "An OpenAPI document was indicated, but its contents were unavailable for schema evaluation.";
    return {
      id: 4, name: "Schema", status: "not_evaluated", score: null, scoreLabel: null,
      checks: [], durationMs: Math.round(performance.now() - start), message,
    };
  }

  // No spec → all five checks fail over a FIXED denominator (score 0), not
  // null. Excluding Bridge 4 from the average when there's no spec made the
  // overall score non-monotone: publishing a mediocre spec could lower it.
  // From an agent's view, unanswerable schema questions are failures of the
  // milieu, not "not applicable".
  if (!hasSpec) {
    const checks: Check[] = NO_SPEC_CHECKS.map(({ id, label }) => ({
      id, label, status: "fail" as const, detail: NO_SPEC_MESSAGES[id],
    }));
    const { score, scoreLabel } = scoreChecks(checks);
    return {
      id: 4, name: "Schema", status: "evaluated", score, scoreLabel, checks,
      durationMs: Math.round(performance.now() - start),
    };
  }

  try {
    // Every Schema check grades the operation collection. Even one unread
    // path can hide operations, request fields and error responses.
    const unread = unreadPathItemCount(spec, budget);
    if (unread) {
      return {
        id: 4, name: "Schema", status: "not_evaluated", score: null, scoreLabel: null, checks: [],
        durationMs: Math.round(performance.now() - start),
        message: `${unread} referenced OpenAPI path item(s) could not be inspected, so the full set of operations is unknown.`,
      };
    }

    const ops = collectOperations(spec, budget);
    const requests = inspectRequests(spec, ops, budget);
    const checks: Check[] = [
      checkOperationIds(spec, ops, budget),
      checkSchemaTypes(spec, requests, budget),
      checkErrorSchemas(spec, ops, budget),
      checkRequiredFields(spec, requests, budget),
      checkDescriptions(spec, requests, budget),
    ];

    const { score, scoreLabel } = scoreChecks(checks);

    return {
      id: 4, name: "Schema", status: "evaluated", score, scoreLabel, checks,
      durationMs: Math.round(performance.now() - start),
    };
  } catch (error) {
    if (!(error instanceof SchemaWorkLimit)) throw error;
    return {
      id: 4, name: "Schema", status: "not_evaluated", score: null, scoreLabel: null, checks: [],
      durationMs: Math.round(performance.now() - start), message: error.message,
    };
  }
}
