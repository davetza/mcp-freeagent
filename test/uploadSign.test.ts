import { describe, it, expect } from "vitest";

import { newUploadToken, signUpload, verifyUpload, UPLOAD_TOKEN_RE } from "../worker/src/receipts/sign.js";

const SECRET = "test-upload-secret-aaaaaaaaaaaaaaaaaaaa";
const OTHER = "different-secret-bbbbbbbbbbbbbbbbbbbb";

function future(): number {
  return Math.floor(Date.now() / 1000) + 900;
}

describe("receipt-upload signing", () => {
  it("newUploadToken produces a 32-hex-char token matching the strict format", () => {
    for (let i = 0; i < 20; i++) {
      const t = newUploadToken();
      expect(t).toMatch(UPLOAD_TOKEN_RE);
      expect(t.length).toBe(32);
    }
  });

  it("sign → verify round-trips for a fresh, unexpired capability", async () => {
    const token = newUploadToken();
    const exp = future();
    const sig = await signUpload(SECRET, token, exp);
    expect(await verifyUpload(SECRET, token, String(exp), sig)).toEqual({ ok: true });
  });

  it("rejects a tampered token (sig no longer matches)", async () => {
    const token = newUploadToken();
    const exp = future();
    const sig = await signUpload(SECRET, token, exp);
    const other = newUploadToken();
    expect(await verifyUpload(SECRET, other, String(exp), sig)).toEqual({ ok: false, reason: "bad_sig" });
  });

  it("rejects a tampered exp (extending the deadline invalidates the sig)", async () => {
    const token = newUploadToken();
    const exp = future();
    const sig = await signUpload(SECRET, token, exp);
    expect(await verifyUpload(SECRET, token, String(exp + 10_000), sig)).toEqual({ ok: false, reason: "bad_sig" });
  });

  it("rejects an expired capability BEFORE checking the signature", async () => {
    const token = newUploadToken();
    const past = Math.floor(Date.now() / 1000) - 5;
    const sig = await signUpload(SECRET, token, past);
    expect(await verifyUpload(SECRET, token, String(past), sig)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a malformed (non-hex / wrong-length) token", async () => {
    const exp = future();
    const sig = await signUpload(SECRET, "not-a-valid-token", exp);
    expect(await verifyUpload(SECRET, "not-a-valid-token", String(exp), sig)).toEqual({ ok: false, reason: "bad_token" });
    expect(await verifyUpload(SECRET, "ABCDEF", String(exp), sig)).toEqual({ ok: false, reason: "bad_token" });
  });

  it("rejects missing exp / sig", async () => {
    const token = newUploadToken();
    expect(await verifyUpload(SECRET, token, null, "x")).toEqual({ ok: false, reason: "bad_exp" });
    expect(await verifyUpload(SECRET, token, String(future()), null)).toEqual({ ok: false, reason: "bad_sig" });
  });

  it("rejects a trailing-garbage exp (strict integer parse)", async () => {
    const token = newUploadToken();
    const exp = future();
    const sig = await signUpload(SECRET, token, exp);
    expect(await verifyUpload(SECRET, token, `${exp}abc`, sig)).toEqual({ ok: false, reason: "bad_exp" });
  });

  it("H-1: a signature made with a DIFFERENT secret does not verify", async () => {
    const token = newUploadToken();
    const exp = future();
    const sig = await signUpload(OTHER, token, exp);
    expect(await verifyUpload(SECRET, token, String(exp), sig)).toEqual({ ok: false, reason: "bad_sig" });
  });

  it("H-1: domain separation — a bare `token|exp` HMAC (signedState-style, no prefix) does NOT verify", async () => {
    // Reproduce what signedState.createSignedState would compute for the same
    // material (message = `${token}|${exp}`, no domain prefix). It must be
    // rejected by verifyUpload, which signs `receipt-upload:v1|token|exp`.
    const token = newUploadToken();
    const exp = future();
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const rawSig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${token}|${exp}`));
    const bytes = new Uint8Array(rawSig);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const noPrefixSig = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    expect(await verifyUpload(SECRET, token, String(exp), noPrefixSig)).toEqual({ ok: false, reason: "bad_sig" });
  });
});
