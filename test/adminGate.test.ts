import { describe, it, expect } from "vitest";
import {
  constantTimeStringEqual,
  checkAdminSecret,
  redactAdminParam,
} from "../worker/src/oauth/adminGate.js";

describe("constantTimeStringEqual", () => {
  it("true for equal strings", () => {
    expect(constantTimeStringEqual("abc123", "abc123")).toBe(true);
  });
  it("false for different strings of equal length", () => {
    expect(constantTimeStringEqual("abc123", "abc124")).toBe(false);
  });
  it("false for different lengths", () => {
    expect(constantTimeStringEqual("abc", "abcd")).toBe(false);
  });
  it("false for empty vs non-empty", () => {
    expect(constantTimeStringEqual("", "x")).toBe(false);
  });
});

describe("checkAdminSecret", () => {
  it("true when provided matches expected", () => {
    expect(checkAdminSecret("s3cret", "s3cret")).toBe(true);
  });
  it("false when provided is null", () => {
    expect(checkAdminSecret(null, "s3cret")).toBe(false);
  });
  it("false when expected is empty", () => {
    expect(checkAdminSecret("s3cret", "")).toBe(false);
  });
  it("false when mismatch", () => {
    expect(checkAdminSecret("wrong", "s3cret")).toBe(false);
  });
});

describe("redactAdminParam (S2: case-insensitive)", () => {
  it("redacts lowercase admin", () => {
    expect(redactAdminParam("https://x.com/authorize?admin=SECRET&a=1")).toBe(
      "https://x.com/authorize?admin=%3Credacted%3E&a=1",
    );
  });
  it("redacts UPPERCASE admin (the S2 bug)", () => {
    const out = redactAdminParam("https://x.com/authorize?ADMIN=SECRET");
    expect(out).toContain("ADMIN=%3Credacted%3E");
    expect(out).not.toContain("SECRET");
  });
  it("redacts MixedCase admin", () => {
    const out = redactAdminParam("https://x.com/authorize?AdMiN=SECRET");
    expect(out).not.toContain("SECRET");
  });
  it("leaves URLs without admin untouched", () => {
    expect(redactAdminParam("https://x.com/authorize?response_type=code")).toBe(
      "https://x.com/authorize?response_type=code",
    );
  });
  it("falls back to regex for unparseable input and still redacts case-insensitively", () => {
    const out = redactAdminParam("not a url ?ADMIN=SECRET&x=1");
    expect(out).not.toContain("SECRET");
  });
});
