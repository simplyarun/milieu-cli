import { OVERSIZED, readJson, spelledWord } from "../../utils/bounded-json.js";
import { authDenied, missingControl, unmeasured } from "../evidence.js";
import { isRecord } from "../../utils/record.js";
import type { Check } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";
import { effectiveOrigin, resolveRedirectUrl, sameSiteOrigin } from "../../utils/url.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GraphqlResult {
  check: Check;
  detected: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Common GraphQL endpoint paths */
const GRAPHQL_PATHS = [
  "/graphql",
  "/api/graphql",
  "/graphql/v1",
  "/api/v1/graphql",
  "/gql",
] as const;

/** Minimal introspection query to confirm a GraphQL endpoint */
const INTROSPECTION_QUERY = JSON.stringify({
  query:
    "{ __schema { queryType { name } mutationType { name } subscriptionType { name } } }",
});

/** An introspection answer holds `__schema` and a refusal mentions introspection; any other body is not parsed. */
const INTROSPECTION_CLAIM = new RegExp(`${spelledWord("__schema")}|${spelledWord("introspection", true)}`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface IntrospectionData {
  queryType: boolean;
  mutationType: boolean;
  subscriptionType: boolean;
}

/**
 * Parse a successful introspection response body.
 * Returns metadata if the response contains valid `data.__schema`,
 * or null if the JSON doesn't match the expected shape.
 */
function parseIntrospectionResponse(body: string): IntrospectionData | typeof OVERSIZED | null {
  // A catch-all site answers every path with the same page, and one parse of a dense body can exhaust the bridge's heap.
  if (!INTROSPECTION_CLAIM.test(body)) return null;
  try {
    const parsed: unknown = readJson(body);
    if (parsed === OVERSIZED) return parsed;
    if (!isRecord(parsed) || !isRecord(parsed.data) || !isRecord(parsed.data.__schema)) return null;
    const schema = parsed.data.__schema;
    const named = (value: unknown) => isRecord(value) && typeof value.name === "string" && !!value.name.trim();
    if (!named(schema.queryType)) return null;
    return { queryType: true, mutationType: named(schema.mutationType), subscriptionType: named(schema.subscriptionType) };
  } catch {
    return null;
  }
}

/**
 * Check if a JSON response body indicates a GraphQL endpoint
 * with introspection disabled (common security practice).
 */
function isIntrospectionDisabled(body: string): boolean | typeof OVERSIZED {
  if (!INTROSPECTION_CLAIM.test(body)) return false;
  try {
    const parsed: unknown = readJson(body);
    if (parsed === OVERSIZED) return parsed;
    if (!isRecord(parsed) || !Array.isArray(parsed.errors)) return false;

    return parsed.errors.some(
      (err: unknown) =>
        isRecord(err) && typeof err.message === "string" &&
        err.message.toLowerCase().includes("introspection"),
    );
  } catch {
    return false;
  }
}

/**
 * Probe common GraphQL endpoint paths via POST introspection query.
 *
 * Detection strategy per path:
 * 1. POST introspection query with Content-Type: application/json
 * 2. Parse response:
 *    - pass: 200 + valid __schema in response
 *    - partial: 200 or 400 with GraphQL errors mentioning introspection
 *    - partial: 401/403 when the control path is absent
 *    - unmeasured: transport failures and site-wide auth gates
 *
 * Returns early on first successful detection (highest confidence first).
 */
export async function checkGraphql(
  baseUrl: string,
  timeout?: number,
  pageUrl?: string,
): Promise<GraphqlResult> {
  const id = "graphql_endpoint";
  const label = "GraphQL Endpoint";

  const origin = effectiveOrigin(baseUrl, pageUrl);
  const post = (url: URL) => httpGet(url.href, {
    method: "POST", timeout, body: INTROSPECTION_QUERY, retry: false, captureFullErrorBody: true,
    headers: { "Content-Type": "application/json", Accept: "application/graphql-response+json, application/json;q=0.9" },
  });
  async function probe(url: URL) {
    const response = await post(url);
    if (!response.ok && response.error.kind === "http_error" &&
        (response.response?.status === 307 || response.response?.status === 308) && response.response.headers.location) {
      const resolved = resolveRedirectUrl(response.response.headers.location, url.href);
      if (resolved.ok) {
        const target = new URL(resolved.url);
        if (sameSiteOrigin(target, url)) return { url: target, response: await post(target) };
      }
    }
    return { url, response };
  }
  // Each answer is read as it arrives and its body let go. Five held while one is parsed are 26 MB, and twice that
  // when a body has a character outside Latin-1.
  const answers = await Promise.all(GRAPHQL_PATHS.map(async path => {
    const { url, response } = await probe(new URL(path, origin));
    const complete = response.ok && !unmeasured(response);
    const introspection = complete ? parseIntrospectionResponse(response.body) : null;
    const body = complete ? response.body :
      !response.ok && response.error.kind === "http_error" && response.error.statusCode === 400 &&
      !response.response?.bodyIncomplete ? response.response?.body : undefined;
    // A body too large to parse is too large for either reading, and one that answered is not a refusal.
    const disabled = introspection === OVERSIZED ? introspection : !!body && !introspection && isIntrospectionDisabled(body);
    return {
      url, introspection, disabled, authDenied: authDenied(response), unmeasured: unmeasured(response),
      budgetExhausted: !response.ok && response.error.kind === "request_budget_exhausted",
    };
  }));

  // Phase 1: Check for successful introspection (pass)
  for (const { url, introspection } of answers) {
    if (introspection && typeof introspection === "object") {
      const capabilities: string[] = [];
      if (introspection.queryType) capabilities.push("query");
      if (introspection.mutationType) capabilities.push("mutation");
      if (introspection.subscriptionType) capabilities.push("subscription");

      return {
        check: {
          id,
          label,
          status: "pass",
          detail: `GraphQL endpoint at ${url.pathname} with ${capabilities.join(", ")} support`,
          data: {
            path: url.pathname,
            introspectionEnabled: true,
            hasQueries: introspection.queryType,
            hasMutations: introspection.mutationType,
            hasSubscriptions: introspection.subscriptionType,
          },
        },
        detected: true,
      };
    }
  }

  // Phase 2: Check for introspection-disabled endpoints (partial)
  const refused = answers.find(answer => answer.disabled === true);
  if (refused) {
    return {
      check: {
        id,
        label,
        status: "partial",
        detail: `GraphQL endpoint detected at ${refused.url.pathname} (introspection disabled)`,
        data: {
          path: refused.url.pathname,
          introspectionEnabled: false,
        },
      },
      detected: true,
    };
  }

  // Phase 3: Check for auth-protected endpoints (partial)
  const protectedEndpoint = answers.find(answer => answer.authDenied);
  if (protectedEndpoint) {
    const { response } = await probe(new URL("milieu-graphql-control", protectedEndpoint.url));
    if (missingControl(response)) {
      return {
        check: {
          id,
          label,
          status: "partial",
          detail: `GraphQL endpoint detected at ${protectedEndpoint.url.pathname} (authentication required)`,
          data: {
            path: protectedEndpoint.url.pathname,
            introspectionEnabled: false,
            protected: true,
          },
        },
        detected: true,
      };
    }
  }

  // Phase 4: Budget starvation is not evidence of absence. A body too large to parse may be an endpoint's answer.
  if (answers.some(answer => answer.disabled === OVERSIZED || answer.unmeasured)) {
    return {
      check: {
        id,
        label,
        status: "error",
        detail: answers.some(answer => answer.budgetExhausted)
          ? "GraphQL discovery incomplete: scan request budget exhausted" : "GraphQL discovery incomplete: a probe could not be measured",
      },
      detected: false,
    };
  }

  // Phase 5: Nothing found
  return {
    check: {
      id,
      label,
      status: "fail",
      detail: "No GraphQL endpoint found", data: { measured: true },
    },
    detected: false,
  };
}
