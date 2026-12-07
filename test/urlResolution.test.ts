import { describe, it, expect } from "vitest";
import { resolveFreeAgentUrl } from "../src/core/client.js";

/**
 * These tests pin the S4 path-traversal guard. The regression that took the
 * worker down (new URL(path, base) discarding /v2) would fail case 1 here —
 * this suite is the closed-loop test for that incident.
 */
describe("resolveFreeAgentUrl", () => {
  describe("happy path (the regression cases)", () => {
    it("resolves a simple path under /v2", () => {
      expect(resolveFreeAgentUrl("/company").toString()).toBe(
        "https://api.freeagent.com/v2/company",
      );
    });

    it("preserves query strings", () => {
      const u = resolveFreeAgentUrl("/invoices?view=paid&from_date=2025-04-06");
      expect(u.pathname).toBe("/v2/invoices");
      expect(u.searchParams.get("view")).toBe("paid");
      expect(u.searchParams.get("from_date")).toBe("2025-04-06");
    });

    it("handles bank_transactions with multiple params", () => {
      const u = resolveFreeAgentUrl("/bank_transactions?bank_account=123&from_date=2026-01-01&per_page=100&page=1");
      expect(u.pathname).toBe("/v2/bank_transactions");
      expect(u.origin).toBe("https://api.freeagent.com");
    });
  });

  describe("traversal / SSRF containment", () => {
    it("rejects a path that escapes /v2 via ..", () => {
      expect(() => resolveFreeAgentUrl("/../company")).toThrow(/escaped \/v2\/ prefix/);
    });

    it("rejects deeper traversal", () => {
      expect(() => resolveFreeAgentUrl("/../../etc/passwd")).toThrow(/escaped \/v2\/ prefix/);
    });

    it("rejects percent-encoded traversal (parser decodes then normalizes)", () => {
      expect(() => resolveFreeAgentUrl("/%2e%2e/company")).toThrow(/escaped \/v2\/ prefix/);
    });

    it("does NOT host-switch on protocol-relative path (stays on origin)", () => {
      // "/v2" + "//evil.com/x" → the // is a path segment, authority is fixed
      // by the literal base prefix → still api.freeagent.com.
      const u = resolveFreeAgentUrl("//evil.com/x");
      expect(u.origin).toBe("https://api.freeagent.com");
    });

    it("rejects a non-leading-slash path", () => {
      expect(() => resolveFreeAgentUrl("company")).toThrow(/must start with/);
    });
  });
});
