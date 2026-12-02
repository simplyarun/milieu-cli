import { describe, it, expect } from "vitest";
import {
  resolveExplanation,
} from "../explanations.js";

describe("resolveExplanation", () => {
  it("returns the plain string for a plain-string entry", () => {
    const result = resolveExplanation("https_available", "pass");
    expect(result).toBe(
      "HTTPS is required for secure communication. AI agents refuse to interact with insecure endpoints.",
    );
  });

  it("returns the same string for all statuses on a plain-string entry", () => {
    const pass = resolveExplanation("https_available", "pass");
    const fail = resolveExplanation("https_available", "fail");
    const partial = resolveExplanation("https_available", "partial");
    const error = resolveExplanation("https_available", "error");
    expect(pass).toBe(fail);
    expect(fail).toBe(partial);
    expect(partial).toBe(error);
  });

  it("returns the status-specific string when available", () => {
    const result = resolveExplanation("http_status", "pass");
    expect(result).toBe(
      "Your product surface returns a clean 200 response — agents can reach your content without issues.",
    );
  });

  it("covers every cause of a partial status", () => {
    expect(resolveExplanation("http_status", "partial")).toMatch(/redirect.*partial body.*too large/);
    expect(resolveExplanation("robots_txt", "partial")).toMatch(/4xx or contains no rules/);
  });

  it("falls back to default when status key is missing", () => {
    // http_status has pass, fail, partial, default — but not error
    const result = resolveExplanation("http_status", "error");
    expect(result).toBe(
      "A non-200 status means agents can't reliably reach your content.",
    );
  });

  it("returns undefined for unknown check ID", () => {
    const result = resolveExplanation("nonexistent_check", "pass");
    expect(result).toBeUndefined();
  });
});
