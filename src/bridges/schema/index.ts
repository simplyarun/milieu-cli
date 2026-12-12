import { contractEvidence } from "../evidence.js";
import { scoreChecks } from "../../core/scoring.js";
import { BRIDGES, type BridgeResult, type Check, type ScanContext } from "../../core/types.js";
import { collectOperations, unreadPathItemCount } from "./oas-types.js";
import { inspectRequests, SchemaWorkBudget, SchemaWorkLimit } from "./schema-sources.js";
import { checkOperationIds } from "./operation-ids.js";
import { checkSchemaTypes } from "./schema-types.js";
import { checkErrorSchemas } from "./error-schemas.js";
import { checkRequiredFields } from "./required-fields.js";
import { checkDescriptions } from "./descriptions.js";

const NO_SPEC_CHECKS = [
  ["schema_operation_ids", "Operation IDs", "without operation IDs, agents cannot map API capabilities to callable functions"],
  ["schema_types_defined", "Schema Types", "without typed schemas, agents cannot construct valid request payloads"],
  ["schema_error_responses", "Error Response Schemas", "without error schemas, agents cannot programmatically handle API failures"],
  ["schema_required_fields", "Required Fields", "without required field markers, agents must guess which parameters are mandatory"],
  ["schema_descriptions", "Field Descriptions", "without field descriptions, agents lack the context to use parameters correctly"],
] as const;

export async function runSchemaBridge(ctx: ScanContext, budget = new SchemaWorkBudget()): Promise<BridgeResult<4>> {
  const start = performance.now();
  const { spec, unread: unreadContract } = contractEvidence(ctx.shared);

  function unavailable(message: string): BridgeResult<4> {
    return {
      ...BRIDGES[4], status: "not_evaluated", score: null, scoreLabel: null, checks: [],
      durationMs: Math.round(performance.now() - start), message,
    };
  }

  function evaluated(checks: Check[]): BridgeResult<4> {
    return {
      ...BRIDGES[4], status: "evaluated", ...scoreChecks(checks), checks,
      durationMs: Math.round(performance.now() - start),
    };
  }

  if (unreadContract) {
    const message = ctx.shared.openApiDiscoveryIncomplete
      ? "OpenAPI discovery was incomplete, so schema quality could not be measured."
      : "An OpenAPI document was indicated, but its contents were unavailable for schema evaluation.";
    return unavailable(message);
  }

  // A missing spec scores zero so publishing a mediocre spec cannot lower the overall score.
  if (spec === undefined) {
    return evaluated(NO_SPEC_CHECKS.map(([id, label, reason]) => ({
      id, label, status: "fail", detail: `No OpenAPI spec detected — ${reason}`,
    })));
  }

  try {
    // Every Schema check grades the operation collection. Even one unread
    // path can hide operations, request fields and error responses.
    const unread = unreadPathItemCount(spec, budget);
    if (unread) {
      return unavailable(`${unread} referenced OpenAPI path item(s) could not be inspected, so the full set of operations is unknown.`);
    }

    const ops = collectOperations(spec, budget);
    const requests = inspectRequests(spec, ops, budget);
    return evaluated([
      checkOperationIds(spec, ops, budget),
      checkSchemaTypes(spec, requests, budget),
      checkErrorSchemas(spec, ops, budget),
      checkRequiredFields(spec, requests, budget),
      checkDescriptions(spec, requests, budget),
    ]);
  } catch (error) {
    if (!(error instanceof SchemaWorkLimit)) throw error;
    return unavailable(error.message);
  }
}
