import { describe, it, expect, vi, beforeEach } from "vitest";
import { parseEvents } from "js-yaml";
import { httpGet } from "../../../utils/http-client.js";
import { checkOpenApi } from "../openapi.js";
import { makeSuccess, make404, makeOpenApiJson, makeSwaggerJson, makeYamlBody } from "./openapi-fixtures.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
vi.mock("js-yaml", async (importOriginal) => {
  const actual = await importOriginal<typeof import("js-yaml")>();
  return { ...actual, parseEvents: vi.fn(actual.parseEvents) };
});
const mockHttpGet = vi.mocked(httpGet);

describe("OpenAPI spec claim before parsing", () => {
  beforeEach(() => { mockHttpGet.mockReset(); vi.mocked(parseEvents).mockClear(); });

  it("parses no spec-path body that names neither openapi nor swagger, and still reports a measured miss", async () => {
    // A catch-all site answers every path with the same page; parsing it at every spec path can exhaust the heap.
    const body = '{"a":"\u2019","x":[' + "{},".repeat(1000) + "{}]}";
    mockHttpGet.mockImplementation(async (url: string) => makeSuccess({ url, headers: { "content-type": "application/json" }, body }));
    const parse = vi.spyOn(JSON, "parse");
    try {
      const result = await checkOpenApi("https://example.com", undefined, [], false);
      expect(result.check).toMatchObject({ status: "fail", data: { measured: true } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
      expect(parseEvents).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("parses no body past the container bound, at a JSON path or a YAML path", async () => {
    // A catch-all site answers every spec path with one body. JSON.parse builds all of it before any bound can be checked.
    const body = `{"openapi": "3.0.0", "paths": {}, "x": [${Array(250_000).fill("{}").join(",")}]}`;
    mockHttpGet.mockImplementation(async (url: string) => makeSuccess({ url, headers: { "content-type": "application/json" }, body }));
    const parse = vi.spyOn(JSON, "parse");
    try {
      const result = await checkOpenApi("https://example.com", undefined, [], false);
      expect(result.check).toMatchObject({ status: "error", data: { measured: false } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
      expect(parseEvents).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    ["a claim at the head of the root", (list: string) => `{"openapi":"3.0.0","paths":{},"x":${list}}`, "error"],
    ["a claim after the list", (list: string) => `{"x":${list},"paths":{},"openapi":"3.0.0"}`, "error"],
    ["a claim in an escaped key beside a long string", (list: string) =>
      `{"info":"${"i".repeat(100_000)}","\\u006fpenapi":"3.1.0","x":${list},"paths":{"/a":{}}}`, "error"],
    ["a claim only inside a member", (list: string) => `{"x":${list},"y":{"openapi":"3.0.0","paths":{}}}`, "fail"],
    ["the word only in a description", (list: string) => `{"description":"openapi","x":${list}}`, "fail"],
    ["a version no spec has", (list: string) => `{"openapi":"latest","paths":{},"x":${list}}`, "fail"],
    ["a claim in text that ends inside the list", (list: string) => `{"openapi":"3.0.0","paths":{},"x":${list.slice(0, -1)}`, "fail"],
  ])("reads what a body past the container bound claims from its root alone: %s", async (_label, document, status) => {
    const body = document(`[${"{},".repeat(250_000)}{}]`);
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ body }));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect((await checkOpenApi("https://example.com", undefined, [], false)).check).toMatchObject({ status, data: { measured: status === "fail" } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    ["claims to be a spec", "openapi: 3.0.0\npaths: {}\nx:\n", "error"],
    ["names a spec key without claiming to be one", "title: openapi notes\nx:\n", "fail"],
  ])("does not parse YAML whose text shows more nodes than a spec may hold, and reports that it %s", async (_label, head, status) => {
    // js-yaml holds about 128 bytes of parser events for each node and has no bound of its own.
    const body = head + "- 1\n".repeat(530_000);
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body }));
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check.status).toBe(status);
    expect(parseEvents).not.toHaveBeenCalled();
  });

  it("builds no document from YAML that parses to more nodes than a spec may hold", async () => {
    // A comma is counted once in the text and is one node, so the estimate lets through what the parser's count stops.
    const body = (entries: number) => `openapi: 3.0.0\npaths: {}\nx: [${Array(entries).fill("1").join(",")}]`;
    const read = async (entries: number) => {
      mockHttpGet.mockReset();
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body: body(entries) }));
      return checkOpenApi("https://example.com", undefined, [], false);
    };
    expect(await read(393_000)).toMatchObject({ detected: true, check: { status: "pass" } });
    expect(await read(400_000)).toMatchObject({ detected: false, specText: null, check: { status: "error", data: { measured: false } } });
    expect(parseEvents).toHaveBeenCalledTimes(2);
  });

  it("takes no spec from a YAML stream of more than one document", async () => {
    const body = "openapi: 3.0.0\npaths: {}\n---\nopenapi: 3.0.0\npaths: {}\n";
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body }));
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check).toMatchObject({ status: "fail", data: { measured: true } });
  });

  it("exposes merged YAML responses to later bridges with explicit overrides preserved", async () => {
    const body = `openapi: 3.1.0
x-errors: &errors
  "400": {description: Invalid}
  "404": {description: Missing}
paths:
  /items:
    get:
      responses:
        <<: *errors
        "400": {description: Invalid item}
        "200": {description: OK}
`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "text/yaml" }, body }));
    const result = await checkOpenApi("https://example.com", undefined, [], false);
    expect(JSON.parse(result.specText!).paths["/items"].get.responses).toEqual({
      200: { description: "OK" }, 400: { description: "Invalid item" }, 404: { description: "Missing" },
    });
  });

  it.each([
    [1, 65, "64 alias uses"],
    [201, 50, "10,000 mappings and keys"],
  ])("reports the YAML refusal when merging %i keys into %i mappings", async (keys, copies, reason) => {
    const entries = Array.from({ length: keys }, (_, i) => `  k${i}: ${i}`).join("\n");
    const merged = Array.from({ length: copies }, (_, i) => `x-copy${i}: {<<: *defaults}`).join("\n");
    const body = `openapi: 3.1.0\npaths: {}\nx-defaults: &defaults\n${entries}\n${merged}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "text/yaml" }, body }));
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check).toMatchObject({
      status: "error", data: { measured: false }, detail: expect.stringContaining(reason),
    });
  });

  it("reports the parser's limit on the number of mappings in one YAML merge sequence", async () => {
    const body = `openapi: 3.1.0\npaths: {}\nx-settings: {<<: [${Array(101).fill("{}").join(",")}]}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "text/yaml" }, body }));
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check).toMatchObject({
      status: "error", data: { measured: false }, detail: expect.stringContaining("100 mappings in a merge sequence"),
    });
  });

  it("still reads a spec at a later path after refusing another body as too large", async () => {
    const large = `{"openapi": "3.0.0", "paths": {}, "x": [${Array(250_000).fill("{}").join(",")}]}`;
    mockHttpGet.mockImplementation(async (url: string) => makeSuccess({ url, headers: { "content-type": "application/json" },
      body: new URL(url).pathname === "/swagger.json" ? '{"swagger": "2.0", "paths": {"/users": {}}}' : large }));
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check).toMatchObject({
      status: "pass", data: { specType: "swagger", endpointCount: 1 },
    });
  });

  it("reads JSON at a YAML path to the depth it reads it at a JSON path", async () => {
    // js-yaml stops flow nesting a level before the shared bound: read as YAML, this text would be too deep.
    const body = `{\n"openapi": "3.0.0", "paths": {}, "x": ${"[".repeat(99)}${"]".repeat(99)}}`;
    const statusWhen = async (served: (path: string) => string | undefined) => {
      mockHttpGet.mockReset();
      mockHttpGet.mockImplementation(async (url: string) => {
        const type = served(new URL(url).pathname);
        // The YAML path settles first.
        if (type !== "application/yaml") await new Promise(resolve => setTimeout(resolve, 5));
        return type ? makeSuccess({ url, headers: { "content-type": type }, body }) : make404();
      });
      return (await checkOpenApi("https://example.com", undefined, [], false)).check.status;
    };
    expect(await statusWhen(path => path === "/openapi.yaml" ? "application/yaml" : undefined)).toBe("pass");
    expect(await statusWhen(path => path === "/openapi.yaml" ? "application/yaml" : "application/json")).toBe("pass");
    expect(parseEvents).not.toHaveBeenCalled();
  });

  it.each([
    ["minified JSON", `{"openapi":"3.0.0","paths":{},"x":${"[".repeat(120)}${"]".repeat(120)}}`],
    ["a flow mapping", `{ openapi: 3.0.0, paths: {}, x: ${"[".repeat(120)}${"]".repeat(120)} }`],
    ["indented JSON", `  {\n  "swagger": "2.0",\n  "paths": {},\n  "x": ${"[".repeat(120)}${"]".repeat(120)}\n}`],
  ])("leaves %s nested past the depth bound unmeasured at a YAML path, as at a JSON path", async (_, body) => {
    const statusAt = async (specPath: string, type: string) => {
      mockHttpGet.mockReset();
      mockHttpGet.mockImplementation(async (url: string) =>
        new URL(url).pathname === specPath ? makeSuccess({ url, headers: { "content-type": type }, body }) : make404());
      return (await checkOpenApi("https://example.com", undefined, [], false)).check.status;
    };
    expect(await statusAt("/openapi.yaml", "application/yaml")).toBe("error");
    if (body.trimStart().startsWith('{"') || body.includes('"swagger"')) expect(await statusAt("/openapi.json", "application/json")).toBe("error");
  });

  it("does not take a deeply nested document for a spec because a nested mapping opens with a spec key", async () => {
    const body = `title: Notes\nitems:\n  - {openapi: 3.0.0}\nx: ${"[".repeat(120)}${"]".repeat(120)}\n`;
    mockHttpGet.mockReset();
    mockHttpGet.mockImplementation(async (url: string) =>
      new URL(url).pathname === "/openapi.yaml" ? makeSuccess({ url, headers: { "content-type": "application/yaml" }, body }) : make404());
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check.status).toBe("fail");
  });

  it("does not walk the nesting of JSON that names a spec key but does not claim to be a spec", async () => {
    const walked = async (body: string) => {
      mockHttpGet.mockReset();
      mockHttpGet.mockImplementation(async (url: string) => makeSuccess({ url, body }));
      // Any walk into the nested object lists its keys.
      let entered = 0;
      const parseJson = JSON.parse;
      const parse = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
        const value = parseJson(text);
        if (text === body) value.x = new Proxy(value.x, { ownKeys(target) { entered++; return Reflect.ownKeys(target); } });
        return value;
      });
      try {
        return { status: (await checkOpenApi("https://example.com", undefined, [], false)).check.status, entered: entered > 0 };
      } finally {
        parse.mockRestore();
      }
    };
    expect(await walked('{"description": "openapi", "x": {"inner": {}}}')).toEqual({ status: "fail", entered: false });
    expect(await walked('{"openapi": "3.0.0", "paths": {}, "x": {"inner": {}}}')).toEqual({ status: "pass", entered: true });
  });

  it.each([
    ["JSON key written with unicode escapes", "application/json", '{"\\u006fpen\\u0061pi": "3.1.0", "paths": {}}'],
    ["JSON key written with upper-case hex escapes", "application/json", '{"\\u006Fpen\\u0061pi": "3.0.0", "paths": {}}'],
    ["JSON swagger key written with unicode escapes", "application/json", '{"\\u0073\\u0077\\u0061\\u0067\\u0067\\u0065\\u0072": "2.0", "paths": {}}'],
    ["JSON with keys in another order and spacing", "application/json", '{\n  "paths" : { },\n  "info": {},\n  "openapi"\t:\n "3.0.3"\n}'],
    ["YAML key with \\x, \\u and \\U escapes", "application/yaml", '"\\x6fpe\\u006eap\\U00000069": 3.1.0\npaths: {}'],
    ["YAML key split by an escaped line break", "application/yaml", '? "open\\\n    api"\n: 3.1.0\npaths: {}'],
    ["YAML key split by an escaped line break and blank lines", "application/yaml", '? "open\\\n\n  \t\r\n    api"\n: 3.1.0\npaths: {}'],
    ["YAML key split by two escaped line breaks", "application/yaml", '? "open\\\n  \\\r\n    api"\n: 3.1.0\npaths: {}'],
    ["YAML key with \\U escapes whose high bits the parser drops", "application/yaml", '"\\U8000006fpen\\UfFfF0061pi": 3.1.0\npaths: {}'],
    ["single-quoted YAML key and value", "application/yaml", "'swagger': '2.0'\npaths: {}"],
    ["YAML flow mapping", "application/yaml", "{openapi: 3.0.0, paths: {}}"],
    ["explicit YAML key with a tag", "application/yaml", "? !!str openapi\n: 3.0.0\npaths: {}"],
    ["YAML key behind a byte order mark, comments and a document marker", "application/yaml", "\uFEFF# spec\n---\nopenapi: &v 3.1.0 # version\nx-version: *v\npaths: {}"],
  ])("still detects a spec whose key is spelled as a %s", async (_label, type, body) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": type }, body }));
    expect((await checkOpenApi("https://example.com")).check.status).toBe("pass");
  });
});

describe("OpenAPI document inspection", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  it.each([null, {}, "latest", "2.0"])("rejects invalid OpenAPI version %j", async (openapi) => {
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: JSON.stringify({ openapi }) })).mockResolvedValue(make404());
    expect((await checkOpenApi("https://example.com")).detected).toBe(false);
  });

  it("returns Check with correct id and label", async () => {
    // All 9 paths return 404
    mockHttpGet.mockResolvedValue(make404());

    const result = await checkOpenApi("https://example.com");
    expect(result.check.id).toBe("openapi_spec");
    expect(result.check.label).toBe("OpenAPI Spec");
  });

  it('returns pass with version and endpoint count for valid JSON OpenAPI 3.x spec', async () => {
    const paths = { "/users": {}, "/items": {}, "/orders": {}, "/products": {}, "/health": {} };
    const body = makeOpenApiJson("3.1.0", paths);

    // First path succeeds, rest 404
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.detail).toBe("OpenAPI 3.1.0 found with 5 endpoints");
    expect(result.check.data).toEqual({
      version: "3.1.0",
      specType: "openapi",
      endpointCount: 5,
      path: "/openapi.json",
      documentUrl: "https://example.com/openapi.json",
    });
    expect(result.detected).toBe(true);
  });

  it("records the final document identity after a redirect and omits private URL components", async () => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      url: "https://user:password@docs.example.net:8443/spec/v1.json?revision=private#fragment",
      redirects: ["https://example.com/openapi.json"],
      body: makeOpenApiJson(),
    }));
    const { check } = await checkOpenApi("https://example.com");
    expect(check.data).toMatchObject({
      path: "/openapi.json", documentUrl: "https://docs.example.net:8443/spec/v1.json", documentHasQuery: true,
    });
    expect(JSON.stringify(check)).not.toMatch(/user:password|revision|private|fragment/);
  });

  it('returns pass with specType "swagger" for valid Swagger 2.0 JSON spec', async () => {
    const paths = { "/users": {}, "/items": {} };
    const body = makeSwaggerJson("2.0", paths);

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "swagger",
      version: "2.0",
      endpointCount: 2,
    });
    expect(result.detected).toBe(true);
  });

  it("returns a parsed YAML spec with the same evidence as a JSON spec", async () => {
    const body = makeYamlBody("3.0.2");

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/yaml" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(JSON.parse(result.specText!)).toMatchObject({ paths: { "/users": { get: { summary: "List users" } } } });
    expect(result.check.detail).toContain("3.0.2");
    expect(result.check.data).toMatchObject({
      version: "3.0.2",
      specType: "openapi",
      path: "/api-docs",
    });
    expect(result.detected).toBe(true);
  });

  it("reads unquoted Swagger 2.0 with wildcard media types in a large ordinary YAML document", async () => {
    const body = "swagger: 2.0\npaths: {}\nproduces: ['*/*']\nx-values: [" + Array(100_001).fill("1").join(",") + "]";
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body }));
    expect(await checkOpenApi("https://example.com")).toMatchObject({ detected: true, specText: expect.stringContaining('{"swagger":"2.0",') });
  });

  it.each([["3.1.0garbage", "fail"], ["3.1.0-beta", "error"]])(
    "recognizes only complete version tokens in a YAML limit diagnostic (%s)", async (version, expected) => {
      const body = `openapi: ${version}\npaths: {}\nx-title: &title Docs\nx-labels: [${Array(65).fill("*title").join(", ")}]`;
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "text/yaml" }, body }));
      expect((await checkOpenApi("https://example.com")).check.status).toBe(expected);
    },
  );

  it("accepts ordinary reusable YAML definitions through anchors and aliases", async () => {
    const body = "openapi: 3.1.0\npaths:\n  /users: &list { get: { operationId: list } }\n  /members: *list";
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(JSON.parse(result.specText!)).toMatchObject({ paths: { "/members": { get: { operationId: "list" } } } });
  });

  it("carries a YAML spec as JSON text, keys that are whole numbers in the order written", async () => {
    // Kept as an object, a key such as 200 would be an index: js-yaml's own mapping reserves an array for it.
    const body = "openapi: 3.0.3\nx-ratio: .inf\npaths:\n  /a:\n    get:\n      responses:\n        default: {description: d}\n" +
      "        200: {description: ok}\n        '404': {description: missing}\n";
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body }));
    const result = await checkOpenApi("https://example.com");
    expect(result.check).toMatchObject({ status: "pass", data: { endpointCount: 1 } });
    // JSON has no infinity, which is written as null.
    expect(result.specText).toBe('{"openapi":"3.0.3","x-ratio":null,"paths":{"/a":{"get":{"responses":' +
      '{"default":{"description":"d"},"200":{"description":"ok"},"404":{"description":"missing"}}}}}}');
  });

  it("leaves a YAML spec unmeasured when its JSON text passes the size a JSON spec can have", async () => {
    // Text written once and named through an alias is written out at every use.
    const body = (copies: number) => `openapi: 3.0.3\npaths: {}\nx-text: &text "${"t".repeat(100_000)}"\nx-copies: [${Array(copies).fill("*text").join(", ")}]`;
    const read = async (copies: number) => {
      mockHttpGet.mockReset();
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body: body(copies) }));
      return checkOpenApi("https://example.com");
    };
    expect(await read(40)).toMatchObject({ detected: true, check: { status: "pass" } });
    expect(await read(60)).toMatchObject({ detected: false, specText: null, check: {
      status: "error", detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect", data: { measured: false } } });
  });

  it("counts the JSON text of a YAML spec as it counts a JSON body, keys that are whole numbers included", async () => {
    // A list of maps written once and named through aliases is written out at every use. Each map is one container
    // and, parsed, a list of 143 entries for its keys: just under ten containers by the JSON count.
    const maps = "- {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 142: 0}\n".repeat(2_000);
    const read = async (uses: number) => {
      const aliases = Array.from({ length: uses }, (_, i) => `x-use${i}: *maps\n`).join("");
      // The comment brings the body to the size its aliases may expand to.
      const body = `openapi: 3.0.3\npaths: {}\nx-maps: &maps\n${maps}${aliases}# ${"x".repeat(1_000_000)}\n`;
      mockHttpGet.mockReset();
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body }));
      const { detected, specText, check } = await checkOpenApi("https://example.com");
      // Megabytes of text have no place in a failure message.
      return { detected, carried: specText !== null, status: check.status, detail: check.detail, measured: check.data?.measured };
    };
    // 24,000 maps are within 250,000 containers by that count, and 26,000 are past it.
    expect(await read(11)).toMatchObject({ detected: true, carried: true, status: "pass" });
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const uses of [12, 64]) {
        expect(await read(uses)).toEqual({ detected: false, carried: false, status: "error", measured: false,
          detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect" });
      }
      // 130,000 such maps parsed are more than a bridge's heap, so the text is counted and not parsed.
      expect(parse.mock.calls.map(([text]) => text.length).filter(length => length > 100_000)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it("leaves a spec unmeasured when a few aliases expand it beyond its size", async () => {
    const values = Array(20_000).fill("1").join(", ");
    const body = `openapi: 3.1.0\npaths: {}\nx-values: &values [${values}]\nx-copy: [*values, *values, *values, *values]`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result).toMatchObject({ detected: false, specText: null, check: {
      status: "error", detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
      data: { measured: false },
    } });
  });

  it("accepts a large spec with one alias when the expansion stays within its size", async () => {
    const paths = Array.from({ length: 12_000 }, (_, i) =>
      `  /r${i}:\n    get: {operationId: g${i}, responses: {'200': {description: ok, content: {application/json: {schema: ${i ? "{type: string}" : "*id"}}}}}}`);
    const body = `openapi: 3.0.3\nx-id: &id {type: string}\npaths:\n${paths.join("\n")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result.check).toMatchObject({ status: "pass", data: { endpointCount: 12_000 } });
  });

  it("stops a billion-laughs document that claims to be a spec without inspecting it", async () => {
    const levels = Array.from({ length: 30 }, (_, i) => `x-l${i + 1}: &l${i + 1} [*l${i}, *l${i}]`);
    const body = `openapi: 3.1.0\npaths: {}\nx-l0: &l0 [lol]\n${levels.join("\n")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result).toMatchObject({ detected: false, specText: null, check: { status: "error", data: { measured: false } } });
  });

  it.each([
    ["an expanded tree", "paths: {}\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
    ["excessive aliases", "paths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]"],
    ["an invalid version", "openapi: latest\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
    ["an invalid version beside a Swagger claim", "openapi: latest\nswagger: '2.0'\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
    ["paths that are not a mapping", "openapi: 3.0.0\npaths: [1]\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
  ])("reports no spec for oversized non-spec YAML with %s", async (_label, body) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const { check } = await checkOpenApi("https://example.com");
    expect(check).toMatchObject({ status: "fail", detail: "No OpenAPI spec found", data: { measured: true } });
  });

  it.each([
    ["cyclic alias", "openapi: 3.1.0\npaths: &paths { /users: *paths }", "fail"],
    ["excessive aliases", "openapi: 3.1.0\npaths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]", "error"],
    ["excessive depth", "swagger: '2.0'\npaths: {}\nx-deep: " + "[".repeat(110) + "]".repeat(110), "error"],
    ["excessive aliases in unquoted Swagger 2", "swagger: 2\npaths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]", "error"],
  ])("separates a malformed spec from one too large to inspect: %s", async (_label, body, status) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    expect((await checkOpenApi("https://example.com")).check.status).toBe(status);
  });

  it.each([
    [99, ""], [99, "1"], [100, ""], [100, "1"],
  ])("judges JSON nested %i levels with leaf %j as deep as the same YAML", async (levels, leaf) => {
    const deep = "[".repeat(levels) + leaf + "]".repeat(levels);
    const statuses = [];
    for (const [type, body] of [
      ["application/yaml", `swagger: '2.0'\npaths: {}\nx-deep: ${deep}`],
      ["application/json", `{"swagger": "2.0", "paths": {}, "x-deep": ${deep}}`],
    ]) {
      mockHttpGet.mockReset();
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": type }, body }));
      statuses.push((await checkOpenApi("https://example.com")).check.status);
    }
    expect(statuses[1]).toBe(statuses[0]);
  });

  it("leaves a JSON spec nested beyond the depth bound unmeasured without keeping it", async () => {
    const body = `{"openapi": "3.0.0", "paths": {}, "x-deep": ${"[".repeat(300)}${"]".repeat(300)}}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ body }));
    expect(await checkOpenApi("https://example.com")).toMatchObject({ detected: false, specText: null, check: {
      status: "error", detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
      data: { measured: false },
    } });
  });

  it("reports no spec for deeply nested JSON that does not claim to be one", async () => {
    const body = `{"openapi": "latest", "paths": {}, "x-deep": ${"[".repeat(300)}${"]".repeat(300)}}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ body }));
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "fail", data: { measured: true } });
  });

  it.each([
    ["JSON", "application/json", (items: string) => `{"openapi": "3.0.0", "paths": {}, "x": [${items}]}`],
    ["YAML", "application/yaml", (items: string) => `openapi: 3.0.0\npaths: {}\nx: [${items}]`],
  ])("inspects a %s spec of 250,000 containers and leaves a larger one unmeasured without keeping it", async (_format, type, document) => {
    // The root, its paths and the list are three of them.
    const body = (containers: number) => document(Array(containers - 3).fill("{}").join(","));
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": type }, body: body(250_000) }));
    expect((await checkOpenApi("https://example.com")).check.status).toBe("pass");
    mockHttpGet.mockReset();
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": type }, body: body(250_001) }));
    const { check, detected, specText } = await checkOpenApi("https://example.com");
    expect(check).toMatchObject({
      status: "error", detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
      data: { measured: false },
    });
    // Compared as a flag: a kept document would print in full.
    expect({ detected, kept: specText !== null }).toEqual({ detected: false, kept: false });
  });

  it("judges a cycle the same whether it comes before or after a large expansion", async () => {
    const cycle = "x-cycle: &cycle [*cycle]";
    const large = "x-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]";
    const statuses = [];
    for (const rest of [`${cycle}\n${large}`, `${large}\n${cycle}`]) {
      mockHttpGet.mockReset();
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
        headers: { "content-type": "application/yaml" }, body: `openapi: 3.1.0\npaths: {}\n${rest}`,
      }));
      statuses.push((await checkOpenApi("https://example.com")).check.status);
    }
    expect(statuses).toEqual(["fail", "fail"]);
  });

  it("leaves a spec unmeasured when an alias nests a deep subtree inside another beyond the depth bound", async () => {
    const nest = (inner: string) => "{a: ".repeat(60) + inner + "}".repeat(60);
    const body = `openapi: 3.1.0\npaths: {}\nx-deep: &deep ${nest("1")}\nx-host: ${nest("*deep")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "error", data: { measured: false } });
  });

  it("leaves a spec unmeasured when its aliases chain deep subtrees into one path thousands of objects long", async () => {
    // Integer keys enumerate first, so the walk enters the last anchor, which reaches every earlier one.
    const nest = (inner: string) => "{a: ".repeat(98) + inner + "}".repeat(98);
    const anchors = Array.from({ length: 64 }, (_, i) => `${63 - i}: &a${i + 1} ${nest(`*a${i}`)}`);
    const body = `openapi: 3.1.0\npaths: {}\n64: &a0 ${nest("1")}\n${anchors.join("\n")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "error", data: { measured: false } });
  });

  it("prefers a readable spec at a later path over one too large to inspect", async () => {
    const values = Array(20_000).fill("1").join(", ");
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.yaml")) return makeSuccess({ url, headers: { "content-type": "application/yaml" },
        body: `openapi: 3.1.0\npaths: {}\nx-values: &values [${values}]\nx-copy: [*values, *values, *values, *values]` });
      if (url.endsWith("/api/v1/openapi.json")) return makeSuccess({ url, body: makeOpenApiJson() });
      return make404();
    });
    const { check } = await checkOpenApi("https://example.com");
    expect(check).toMatchObject({ status: "pass", data: { path: "/api/v1/openapi.json" } });
  });

  it.each([
    ["malformed document", "paths: [unterminated"],
    ["wrong paths shape", "paths: []"],
    ["custom tag", "paths: !custom {}"],
    ["cyclic alias", "paths: &paths { /users: *paths }"],
    ["excessive aliases", "paths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]"],
    ["multiple documents", "paths: {}\n---\nopenapi: 3.0.0"],
    ["excessive depth", "paths: {}\nx-deep: " + "[".repeat(110) + "]".repeat(110)],
  ])("does not pass YAML with %s", async (_label, payload) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" },
      body: "openapi: 3.1.0\n" + payload,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result.detected).toBe(false);
    expect(result.specText).toBeNull();
  });

  it("rejects HTML response at /swagger (Content-Type text/html) -- returns fail", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<!DOCTYPE html><html><body>Swagger UI</body></html>",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("rejects JSON response without openapi/swagger key -- returns fail", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "some api", version: "1.0" }),
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it('returns fail with "No OpenAPI spec found" when all paths return 404', async () => {
    mockHttpGet.mockResolvedValue(make404());

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.check.detail).toBe("No OpenAPI spec found");
    expect(result.detected).toBe(false);
  });

  it("returns pass when first path is 404 but second path has valid spec", async () => {
    const body = makeOpenApiJson("3.0.1", { "/api/v1/data": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      // /swagger.json (second path) has the valid spec
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      version: "3.0.1",
      endpointCount: 1,
      path: "/swagger.json",
    });
  });

  it("counts endpoints from paths object keys", async () => {
    const paths = {
      "/a": {}, "/b": {}, "/c": {}, "/d": {}, "/e": {},
      "/f": {}, "/g": {}, "/h": {}, "/i": {}, "/j": {},
    };
    const body = makeOpenApiJson("3.0.0", paths);

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.data).toMatchObject({ endpointCount: 10 });
  });

  it("tries JSON.parse fallback for unknown Content-Type with JSON body", async () => {
    const body = makeOpenApiJson("3.0.3", { "/test": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/v3/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      version: "3.0.3",
      specType: "openapi",
    });
    expect(result.detected).toBe(true);
  });

  it("probes exactly 24 paths then falls through to the API catalog and registry", async () => {
    mockHttpGet.mockResolvedValue(make404());

    await checkOpenApi("https://example.com");

    // 17 spec paths + 7 doc UI paths + 1 catalog + 1 registry lookup = 26
    expect(mockHttpGet).toHaveBeenCalledTimes(26);
  });

  it("fires all 24 path probes in parallel, then checks the API catalog and registry", async () => {
    const callOrder: string[] = [];
    let resolveCount = 0;

    mockHttpGet.mockImplementation(async (url: string) => {
      callOrder.push(url);
      resolveCount++;
      return make404();
    });

    await checkOpenApi("https://example.com");

    // 24 parallel probes followed by the API catalog and registry
    expect(callOrder).toHaveLength(26);
    expect(resolveCount).toBe(26);
    expect(callOrder[24]).toContain("/.well-known/api-catalog");
    expect(callOrder[25]).toContain("apis.guru");
  });

  it("rejects application/xhtml+xml Content-Type as HTML", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/xhtml+xml" },
          body: "<html><body>API Docs</body></html>",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("handles application/vnd.oai.openapi+json Content-Type", async () => {
    const body = makeOpenApiJson("3.1.0", { "/items": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/vnd.oai.openapi+json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "openapi",
      version: "3.1.0",
    });
  });

  it("passes timeout option to httpGet", async () => {
    mockHttpGet.mockResolvedValue(make404());

    await checkOpenApi("https://example.com", 5000);

    // Verify timeout was passed
    for (const call of mockHttpGet.mock.calls) {
      expect(call[1]).toMatchObject({ timeout: 5000 });
    }
  });

  it("returns pass for Swagger 2.0 YAML spec", async () => {
    const yamlBody = `swagger: "2.0"
info:
  title: Test
paths:
  /users:
    get:
      summary: List`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/yaml" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "swagger",
      version: "2.0",
    });
    expect(result.detected).toBe(true);
  });

  it("returns fail for non-JSON non-YAML response body", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body: "This is not a spec",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("returns fail for JSON that starts with { but is not valid JSON", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body: "{ invalid json :::",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("handles empty paths object in JSON spec", async () => {
    const body = makeOpenApiJson("3.0.0", {});

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ endpointCount: 0 });
  });

  it("returns correct endpointCount from YAML spec", async () => {
    const yamlBody = `openapi: "3.0.0"
info:
  title: Test
paths:
  /users:
    get:
      summary: List users
  /items:
    get:
      summary: List items
  /orders:
    post:
      summary: Create order`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/yaml" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ endpointCount: 3 });
  });

  it("handles application/vnd.oai.openapi Content-Type as YAML", async () => {
    const yamlBody = `openapi: "3.1.0"
info:
  title: Test
paths:
  /data:
    get:
      summary: Get data`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/vnd.oai.openapi" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "openapi",
      version: "3.1.0",
    });
    expect(result.detected).toBe(true);
  });

  it("uses first valid spec found in path order", async () => {
    const body = makeOpenApiJson("3.0.0", { "/test": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: makeSwaggerJson("2.0", { "/alt": {} }),
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.data).toMatchObject({ path: "/openapi.json" });
  });

  it("handles application/x-yaml Content-Type as YAML", async () => {
    const yamlBody = `openapi: "3.0.1"
info:
  title: Test
paths:
  /health:
    get:
      summary: Health check`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/x-yaml" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "openapi",
      version: "3.0.1",
    });
    expect(result.detected).toBe(true);
  });
});
