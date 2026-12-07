/**
 * HMAC-signed, short-lived capability URL for the receipt-upload endpoint.
 *
 * DELIBERATELY SEPARATE from upstream/signedState.ts (security review H-1):
 *  - signedState signs `<nonce>|<ts>` for the inner-FreeAgent OAuth CSRF state,
 *    which travels to FreeAgent + into browser history / callback URLs.
 *  - This signs `receipt-upload:v1|<token>|<exp>` with a DEDICATED secret
 *    (UPLOAD_SIGNING_SECRET) and a DOMAIN-SEPARATED, versioned message prefix.
 *  Without both the separate key AND the prefix, the two protocols' signed
 *  messages are structurally identical (hex `|` unix-seconds) and a signature
 *  from one would validate for the other — a bidirectional forgery. Keep them
 *  apart; never verify an upload capability with verifySignedState (or vice
 *  versa).
 */

/** Versioned, domain-separated message the signature is computed over. */
const MESSAGE_PREFIX = "receipt-upload:v1";

/** Upload token format: exactly 32 lowercase hex chars (16 random bytes). */
export const UPLOAD_TOKEN_RE = /^[0-9a-f]{32}$/;

function bytesToHex(buf: Uint8Array): string {
  let s = "";
  for (let i = 0; i < buf.length; i++) s += buf[i].toString(16).padStart(2, "0");
  return s;
}

function bytesToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacSign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return bytesToBase64Url(sig);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Generate a fresh 32-hex-char upload token. */
export function newUploadToken(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

/** Sign `<prefix>|<token>|<exp>` — `exp` is an absolute unix-seconds deadline. */
export async function signUpload(secret: string, token: string, exp: number): Promise<string> {
  return hmacSign(secret, `${MESSAGE_PREFIX}|${token}|${exp}`);
}

export type UploadVerifyResult =
  | { ok: true }
  | { ok: false; reason: "bad_token" | "bad_exp" | "expired" | "bad_sig" };

/**
 * Verify a capability URL's token/exp/sig. Order matters: cheap structural
 * checks first, constant-time signature compare last. `exp` is an absolute
 * deadline (not an issue time), so no server-side TTL constant is needed here —
 * the mint side chooses the window.
 */
export async function verifyUpload(
  secret: string,
  token: string,
  expRaw: string | null,
  sig: string | null,
): Promise<UploadVerifyResult> {
  if (!UPLOAD_TOKEN_RE.test(token)) return { ok: false, reason: "bad_token" };
  if (!sig) return { ok: false, reason: "bad_sig" };
  if (!expRaw) return { ok: false, reason: "bad_exp" };
  // Strict integer parse — reject trailing-garbage exp (Number, not parseInt,
  // which would accept "1784287405abc"). Non-exploitable, but keeps the signed
  // value and the presented value byte-identical.
  const exp = Number(expRaw);
  if (!Number.isInteger(exp)) return { ok: false, reason: "bad_exp" };
  if (Math.floor(Date.now() / 1000) > exp) return { ok: false, reason: "expired" };

  const expected = await signUpload(secret, token, exp);
  return timingSafeEqual(expected, sig) ? { ok: true } : { ok: false, reason: "bad_sig" };
}
