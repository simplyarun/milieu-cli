import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpSuccess, HttpFailure } from "../../../core/types.js";

vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
}));

import { checkGraphql } from "../graphql.js";
import { httpGet } from "../../../utils/http-client.js";

const mockHttpGet = vi.mocked(httpGet);

// --- Helpers ---

function makeSuccess(body: string, overrides: Partial<HttpSuccess> = {}): HttpSuccess {
  return {
    ok: true,
    url: "https://example.com/graphql",
    status: 200,
    headers: { "content-type": "application/json" },
    body,
    redirects: [],
    durationMs: 50,
    ...overrides,
  };
}

function make404(): HttpFailure {
  return {
    ok: false,
    error: { kind: "http_error", message: "HTTP 404 Not Found", statusCode: 404, url: "https://example.com/graphql" },
  };
}

function make401(): HttpFailure {
  return {
    ok: false,
    error: { kind: "http_error", message: "HTTP 401 Unauthorized", statusCode: 401, url: "https://example.com/graphql" },
  };
}

function make403(): HttpFailure {
  return {
    ok: false,
    error: { kind: "http_error", message: "HTTP 403 Forbidden", statusCode: 403, url: "https://example.com/graphql" },
  };
}

function makeIntrospectionResponse(opts: {
  query?: boolean;
  mutation?: boolean;
  subscription?: boolean;
} = {}): string {
  const schema: Record<string, unknown> = {};
  if (opts.query !== false) schema.queryType = { name: "Query" };
  if (opts.mutation) schema.mutationType = { name: "Mutation" };
  if (opts.subscription) schema.subscriptionType = { name: "Subscription" };
  return JSON.stringify({ data: { __schema: schema } });
}

function makeIntrospectionDisabledResponse(): string {
  return JSON.stringify({
    errors: [{ message: "GraphQL introspection is not allowed" }],
  });
}

// --- Tests ---

describe("checkGraphql", () => {
  beforeEach(() => {
    mockHttpGet.mockReset();
  });

  it("returns Check with id 'graphql_endpoint' and label 'GraphQL Endpoint'", async () => {
    mockHttpGet.mockResolvedValue(make404());
    const result = await checkGraphql("https://example.com");
    expect(result.check.id).toBe("graphql_endpoint");
    expect(result.check.label).toBe("GraphQL Endpoint");
  });

  it("probes exactly 5 paths", async () => {
    mockHttpGet.mockResolvedValue(make404());
    await checkGraphql("https://example.com");
    expect(mockHttpGet).toHaveBeenCalledTimes(5);
  });

  it("probes the homepage's canonical origin, including the auth control", async () => {
    const landed = "https://www.example.com";
    mockHttpGet.mockImplementation(async url => url === landed + "/graphql" ? make401() : make404());
    expect((await checkGraphql("http://example.com", 500, landed + "/home")).check).toMatchObject({
      status: "partial", data: { protected: true },
    });
    expect(mockHttpGet.mock.calls.map(([url]) => new URL(url).origin)).toEqual(Array(6).fill(landed));
  });

  it.each([307, 308])("resends a POST once after a same-site %i", async status => {
    const origin = "https://example.com";
    mockHttpGet.mockImplementation(async url => {
      if (url === origin + "/graphql/") return makeSuccess(makeIntrospectionResponse());
      if (url !== origin + "/graphql") return make404();
      return { ok: false, error: { kind: "http_error", statusCode: status, message: "Redirect", url },
        response: { status, headers: { location: "/graphql/" }, body: "" } };
    });
    expect((await checkGraphql(origin)).check).toMatchObject({ status: "pass", data: { path: "/graphql/" } });
    expect(mockHttpGet).toHaveBeenCalledWith(origin + "/graphql/", expect.objectContaining({
      method: "POST", body: expect.stringContaining("__schema"),
    }));
  });

  it.each([[308, "https://other.example/graphql"], [301, "/graphql/"], [308, "http://example.com/graphql"]])(
    "leaves the POST at its original URL on %i to %s", async (status, location) => {
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce({ ok: false,
        error: { kind: "http_error", statusCode: status, message: "Redirect", url: "https://example.com/graphql" },
        response: { status, headers: { location }, body: "" },
      });
      expect((await checkGraphql("https://example.com")).check).toMatchObject({ status: "fail", data: { measured: true } });
      expect(mockHttpGet).toHaveBeenCalledTimes(5);
    },
  );

  it("sends POST requests with introspection query body", async () => {
    mockHttpGet.mockResolvedValue(make404());
    await checkGraphql("https://example.com");

    const firstCall = mockHttpGet.mock.calls[0];
    const opts = firstCall[1]!;
    expect(opts.method).toBe("POST");
    expect(opts.body).toContain("__schema");
    expect(opts.headers).toMatchObject({
      "Content-Type": "application/json",
      Accept: expect.stringContaining("application/graphql-response+json"),
    });
  });

  it("returns pass with metadata when introspection succeeds", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(makeIntrospectionResponse({ query: true, mutation: true })),
    );

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.detected).toBe(true);
    expect(result.check.data?.path).toBe("/graphql");
    expect(result.check.data?.introspectionEnabled).toBe(true);
    expect(result.check.data?.hasQueries).toBe(true);
    expect(result.check.data?.hasMutations).toBe(true);
    expect(result.check.detail).toContain("query, mutation");
  });

  it("detects subscription support", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(makeIntrospectionResponse({ query: true, subscription: true })),
    );

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data?.hasSubscriptions).toBe(true);
    expect(result.check.detail).toContain("subscription");
  });

  it("returns partial when introspection is disabled", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(makeIntrospectionDisabledResponse()),
    );

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.detected).toBe(true);
    expect(result.check.data?.introspectionEnabled).toBe(false);
    expect(result.check.detail).toContain("introspection disabled");
  });

  it("recognizes a GraphQL introspection error returned with HTTP 400", async () => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce({
      ok: false, error: { kind: "http_error", message: "HTTP 400", statusCode: 400, url: "https://example.com/graphql" },
      response: { status: 400, headers: {}, body: makeIntrospectionDisabledResponse() },
    });
    expect((await checkGraphql("https://example.com")).check).toMatchObject({ status: "partial", data: { introspectionEnabled: false } });
  });

  it("leaves a blanket auth barrier and incomplete probes unmeasured", async () => {
    mockHttpGet.mockResolvedValue(make401());
    expect(await checkGraphql("https://example.com")).toMatchObject({ detected: false, check: { status: "error" } });
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce({
      ok: false, error: { kind: "timeout", message: "deadline", url: "https://example.com/graphql" },
    });
    expect((await checkGraphql("https://example.com")).check.status).toBe("error");
  });

  it("returns partial when endpoint returns 401", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(make401());

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.detected).toBe(true);
    expect(result.check.data?.protected).toBe(true);
    expect(result.check.detail).toContain("authentication required");
  });

  it("returns partial when endpoint returns 403", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(make403());

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.detected).toBe(true);
  });

  it("returns fail when all paths return 404", async () => {
    mockHttpGet.mockResolvedValue(make404());

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
    expect(result.check.detail).toBe("No GraphQL endpoint found");
  });

  it("prefers introspection pass over introspection-disabled partial", async () => {
    // First path: introspection disabled. Second path: introspection works.
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(makeIntrospectionDisabledResponse()),
    );
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(makeIntrospectionResponse({ query: true })),
    );

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data?.path).toBe("/api/graphql");
  });

  it("prefers introspection-disabled partial over auth-protected partial", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(make401());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(makeIntrospectionDisabledResponse()),
    );

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.check.detail).toContain("introspection disabled");
    expect(result.check.data?.path).toBe("/api/graphql");
  });

  it("ignores non-JSON 200 responses", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess("<html>Not GraphQL</html>"));

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("fail");
  });

  it("ignores invalid JSON responses", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess("{not valid json"));

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("fail");
  });

  it("ignores JSON responses without __schema", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess(JSON.stringify({ data: { users: [] } })),
    );

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("fail");
  });

  it("passes timeout option to httpGet", async () => {
    mockHttpGet.mockResolvedValue(make404());
    await checkGraphql("https://example.com", 5000);

    for (const call of mockHttpGet.mock.calls) {
      expect(call[1]?.timeout).toBe(5000);
    }
  });

  it("detects endpoint at non-first path", async () => {
    // All 404 except /api/v1/graphql (4th path)
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.includes("/api/v1/graphql")) {
        return makeSuccess(makeIntrospectionResponse({ query: true }));
      }
      return make404();
    });

    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data?.path).toBe("/api/v1/graphql");
  });

  it("parses no body that cannot be an introspection answer, and still reports a measured miss", async () => {
    // A catch-all site answers every POST with the same page; parsing each copy can exhaust the heap.
    const body = '{"a":"’","x":[' + "{},".repeat(1000) + "{}]}";
    mockHttpGet.mockResolvedValue(makeSuccess(body));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect((await checkGraphql("https://example.com")).check).toMatchObject({ status: "fail", data: { measured: true } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    ["an introspection answer", '{"data":{"__schema":{"queryType":{"name":"Query"}}}'],
    ["an introspection refusal", '{"errors":[{"message":"GraphQL introspection is not allowed"}]'],
  ])("parses no body that opens more than 250,000 objects and arrays, and leaves %s unmeasured", async (_label, head) => {
    // JSON.parse builds every value before it returns or throws: within the response limit, more than the bridge's heap.
    const dense = (extra: number) => `${head},"x":[${"{},".repeat(extra)}{}]}`;
    const body = dense(250_000);
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess(body));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await checkGraphql("https://example.com")).toMatchObject({ detected: false, check: {
        status: "error", detail: "GraphQL discovery incomplete: a probe could not be measured" } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
    // The answer opens four and the refusal three beside the list: this body opens 250,000 or one fewer.
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess(dense(249_994)));
    expect((await checkGraphql("https://example.com")).detected).toBe(true);
  });

  it.each([
    ["an escaped __schema key", '{"data":{"\\u005f\\u005Fschema":{"queryType":{"name":"Query"}}}}', "pass"],
    ["an escaped introspection message", '{"errors":[{"message":"GraphQL \\u0069ntrospection is not allowed"}]}', "partial"],
    ["an upper-case introspection message", '{"errors":[{"message":"INTROSPECTION DISABLED"}]}', "partial"],
  ])("still reads a body with %s", async (_label, body, status) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess(body));
    expect((await checkGraphql("https://example.com")).check.status).toBe(status);
  });

  it("does not take an introspection answer from an HTTP 400 body", async () => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce({
      ok: false, error: { kind: "http_error", message: "HTTP 400", statusCode: 400, url: "https://example.com/graphql" },
      response: { status: 400, headers: {}, body: makeIntrospectionResponse() },
    });
    expect((await checkGraphql("https://example.com")).check.status).toBe("fail");
  });

  it("does not read an introspection refusal from an incomplete HTTP 400 body", async () => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce({
      ok: false, error: { kind: "http_error", message: "HTTP 400", statusCode: 400, url: "https://example.com/graphql" },
      response: { status: 400, headers: {}, body: makeIntrospectionDisabledResponse(), bodyIncomplete: true },
    });
    expect((await checkGraphql("https://example.com")).check.status).toBe("fail");
  });

  it.each([["an introspection answer", makeIntrospectionResponse()], ["an introspection refusal", makeIntrospectionDisabledResponse()]])(
    "does not grade %s whose body was cut short", async (_label, body) => {
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess(body, { bodyIncomplete: true }));
      expect((await checkGraphql("https://example.com")).check.status).toBe("error");
    },
  );
});

describe("checkGraphql under request-budget exhaustion", () => {
  const budgetDenied = {
    ok: false as const,
    error: { kind: "request_budget_exhausted" as const, message: "Scan request budget exhausted", url: "https://example.com/graphql" },
  };

  it("reports error (not fail) when probes were denied by the scan budget", async () => {
    mockHttpGet.mockResolvedValue(budgetDenied);
    const result = await checkGraphql("https://example.com");
    expect(result.check.status).toBe("error");
    expect(result.check.detail).toContain("budget");
    expect(result.detected).toBe(false);
  });
});

it("ignores a site-wide gate that exempts the well-known directory", async () => {
  mockHttpGet.mockImplementation(async url => new URL(url).pathname.startsWith("/.well-known/") ? make404() : make401());
  expect(await checkGraphql("https://example.com")).toMatchObject({ detected: false, check: { status: "error" } });
});
