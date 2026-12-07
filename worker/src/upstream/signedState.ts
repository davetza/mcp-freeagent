/**
 * HMAC-signed OAuth state. Stateless — no KV roundtrip. Format:
 *   <nonce_hex>.<timestamp_seconds>.<signature_b64url>
 *
 * Signature is HMAC-SHA-256 over "<nonce_hex>|<timestamp_seconds>" using
 * env.STATE_SIGNING_SECRET. Verifier recomputes and constant-time compares,
 * and rejects timestamps older than `STATE_TTL_SECONDS`.
 */

const STATE_TTL_SECONDS = 600; // 10 minutes

function bytesToHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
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

export async function createSignedState(secret: string): Promise<string> {
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await hmacSign(secret, `${nonce}|${timestamp}`);
  return `${nonce}.${timestamp}.${signature}`;
}

export async function verifySignedState(secret: string, state: string): Promise<boolean> {
  const parts = state.split(".");
  if (parts.length !== 3) return false;
  const [nonce, tsStr, providedSig] = parts;
  const timestamp = Number.parseInt(tsStr, 10);
  if (!Number.isFinite(timestamp)) return false;

  const ageSeconds = Math.floor(Date.now() / 1000) - timestamp;
  if (ageSeconds < 0 || ageSeconds > STATE_TTL_SECONDS) return false;

  const expectedSig = await hmacSign(secret, `${nonce}|${timestamp}`);
  return timingSafeEqual(expectedSig, providedSig);
}
