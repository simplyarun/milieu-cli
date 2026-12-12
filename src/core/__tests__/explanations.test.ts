import { describe, it, expect } from "vitest";
import {
  resolveExplanation,
} from "../explanations.js";

describe("resolveExplanation", () => {
  it("distinguishes an unavailable probe from a TLS failure", () => {
    expect(resolveExplanation("https_available", "pass")).toContain("answered over HTTPS");
    expect(resolveExplanation("https_available", "fail")).toContain("TLS handshake failed");
    expect(resolveExplanation("https_available", "error")).toContain("could not verify HTTPS");
    expect(resolveExplanation("http_status", "error")).toContain("could not measure");
  });

  it("returns the same text for all statuses on a plain-string entry", () => {
    const pass = resolveExplanation("crawler_policy_gptbot", "pass");
    expect(pass).toContain("GPTBot");
    expect(resolveExplanation("crawler_policy_gptbot", "error")).toBe(pass);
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
    expect(resolveExplanation("robots_txt", "error")).toContain("Crawlers consult");
  });

  it("returns undefined for unknown check ID", () => {
    const result = resolveExplanation("nonexistent_check", "pass");
    expect(result).toBeUndefined();
  });
});
