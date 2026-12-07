/**
 * PUT /receipt-upload/<token>?exp=<unix>&sig=<hmac>
 *
 * Unauthenticated-EXCEPT-by-signature capability endpoint (the signed URL was
 * minted by an OAuth-gated freeagent_prepare_receipt_upload call). It only ever
 * WRITES content-constrained bytes into a short-TTL, dedicated KV namespace —
 * it grants no reads and cannot create an expense (that stays OAuth-gated).
 *
 * Hardening (security review):
 *  - H-1: verified with the DEDICATED, domain-separated signer (sign.ts).
 *  - M-1: signature verified BEFORE the body is touched; body is stream-capped
 *    at 5 MB (Content-Length is never trusted as the gate).
 *  - M-2: token is strictly `^[0-9a-f]{32}$` (in verifyUpload) before it is ever
 *    used to build a KV key; bytes land in the dedicated RECEIPT_KV, never in
 *    the FreeAgent-credential namespace.
 *  - M-3: best-effort PUT-once (409 if the slot is already filled). KV has no
 *    atomic CAS, so this is best-effort, not a hard single-write guarantee.
 *  - L-1: rate-limited by IP (RECEIPT_UPLOAD_RATELIMIT).
 *  - L-2: the full request URL (token + sig) is never logged.
 */
import type { Context } from "hono";

import type { Env } from "../env.js";
import { consoleLogger } from "../log.js";
import { buildAttachmentFromBytes, ReceiptFetchError } from "../../../src/core/fetchReceipt.js";
import { verifyUpload } from "./sign.js";
import { MAX_RECEIPT_BYTES, RECEIPT_KV_TTL_SECONDS, receiptKey } from "./uploadSource.js";

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Read a ReadableStream body with a hard byte cap, aborting if exceeded. */
async function readCappedBody(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ReceiptFetchError(`Upload exceeds the ${maxBytes}-byte cap.`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Hono handler for PUT /receipt-upload/:token. Registered on the defaultHandler
 * app (non-/mcp routes land there). Returns a small JSON body on every path;
 * never echoes token/sig.
 */
export async function handleReceiptUpload(c: Context<{ Bindings: Env }>): Promise<Response> {
  const secret = c.env.UPLOAD_SIGNING_SECRET;
  const kv = c.env.RECEIPT_KV;
  if (!secret || !kv) {
    return json(503, { error: "Receipt upload is not configured on this deployment." });
  }

  const token = c.req.param("token") ?? ""; // empty fails the strict regex in verifyUpload
  const url = new URL(c.req.url);
  const exp = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig");
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";

  // 1) Verify the capability signature FIRST — before the body is read (M-1) and
  //    before the token touches a KV key (M-2). verifyUpload also enforces the
  //    strict token format and the exp deadline.
  const verdict = await verifyUpload(secret, token, exp, sig);
  if (!verdict.ok) {
    consoleLogger.warn(`PUT /receipt-upload rejected (${verdict.reason}) ip=${ip}`);
    const status = verdict.reason === "expired" ? 410 : 403;
    return json(status, { error: `Upload capability invalid: ${verdict.reason}.` });
  }

  // 2) Rate-limit AFTER the cheap crypto check but BEFORE buffering any body (L-1).
  try {
    const { success } = await c.env.RECEIPT_UPLOAD_RATELIMIT.limit({ key: ip });
    if (!success) {
      consoleLogger.warn(`PUT /receipt-upload rate-limited ip=${ip}`);
      return json(429, { error: "Too many upload requests. Wait 60s." });
    }
  } catch (err) {
    // Fail-open on a transient limiter error (matches the /oauth/register wrapper).
    consoleLogger.error(
      `RECEIPT_UPLOAD_RATELIMIT error (failing open): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 3) Best-effort PUT-once: refuse if this token's slot is already filled (M-3).
  const key = receiptKey(token);
  if ((await kv.get(key, "arrayBuffer")) !== null) {
    consoleLogger.warn(`PUT /receipt-upload duplicate for an already-filled token ip=${ip}`);
    return json(409, { error: "This upload token has already been used." });
  }

  // 4) Read the body with a hard streamed cap, then apply the SAME content floor
  //    as every other ingestion path (magic-byte + size). A body that isn't a
  //    PDF/PNG/JPEG/GIF (or is oversized) is rejected here — nothing is stored.
  let bytes: Uint8Array;
  try {
    bytes = await readCappedBody(c.req.raw.body, MAX_RECEIPT_BYTES);
    buildAttachmentFromBytes(bytes); // throws ReceiptFetchError on type/size
  } catch (err) {
    if (err instanceof ReceiptFetchError) {
      return json(415, { error: err.message });
    }
    consoleLogger.error(`PUT /receipt-upload body read failed ip=${ip}`);
    return json(400, { error: "Could not read the uploaded body." });
  }

  await kv.put(key, bytes, { expirationTtl: RECEIPT_KV_TTL_SECONDS });
  consoleLogger.info(`Receipt staged (${bytes.byteLength} bytes) ip=${ip}`);
  return json(200, { ok: true, bytes: bytes.byteLength });
}
