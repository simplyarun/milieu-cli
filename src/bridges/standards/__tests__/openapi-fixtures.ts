import type { HttpSuccess, HttpFailure } from "../../../core/types.js";

export function makeSuccess(
  overrides: Partial<HttpSuccess> = {},
): HttpSuccess {
  return {
    ok: true,
    url: "https://example.com",
    status: 200,
    headers: { "content-type": "application/json" },
    body: "{}",
    redirects: [],
    durationMs: 50,
    ...overrides,
  };
}

export function make404(): HttpFailure {
  return {
    ok: false,
    error: {
      kind: "http_error",
      message: "HTTP 404 Not Found",
      statusCode: 404,
      url: "https://example.com",
    },
  };
}

export function make401(): HttpFailure {
  return {
    ok: false,
    error: {
      kind: "http_error",
      message: "HTTP 401 Unauthorized",
      statusCode: 401,
      url: "https://example.com",
    },
  };
}

export function make403(): HttpFailure {
  return {
    ok: false,
    error: {
      kind: "http_error",
      message: "HTTP 403 Forbidden",
      statusCode: 403,
      url: "https://example.com",
    },
  };
}

export function makeOpenApiJson(version = "3.1.0", paths: Record<string, unknown> = {}): string {
  return JSON.stringify({ openapi: version, info: { title: "Test" }, paths });
}

export function makeSwaggerJson(version = "2.0", paths: Record<string, unknown> = {}): string {
  return JSON.stringify({ swagger: version, info: { title: "Test" }, paths });
}

export function makeYamlBody(version = "3.1.0"): string {
  return `openapi: "${version}"
info:
  title: Test API
paths:
  /users:
    get:
      summary: List users
  /items:
    get:
      summary: List items
`;
}

// --- Tests ---
