/**
 * Presigned-upload receipt source (the Worker's implementation of the core
 * `UploadedReceiptSource` seam — parallels appsScriptGmailSource for Gmail).
 *
 * Data path for a chat-uploaded receipt:
 *   client disk --(PUT raw bytes)--> Worker /receipt-upload/<token> --> RECEIPT_KV
 *   then freeagent_create_expense_from_upload reads+deletes the staged bytes
 *   server-side and attaches them. The bytes NEVER enter the model context — the
 *   model only ever carries an opaque token + a short-lived capability URL.
 *
 * prepare() mints an HMAC capability URL (see sign.ts — dedicated secret +
 * domain separation, security review H-1). fetch() consumes the staged bytes
 * exactly once. The bytes are validated (magic-byte + 5 MB) at BOTH the PUT
 * endpoint and again in core's buildAttachmentFromBytes — the content floor can
 * never be skipped.
 */
import type { UploadedReceiptSource } from "../../../src/core/tools/expenses.js";
import type { Env } from "../env.js";
import { newUploadToken, signUpload } from "./sign.js";

/** Capability-URL validity window (seconds). Kept short (security review L-2). */
export const UPLOAD_TTL_SECONDS = 900; // 15 minutes to PUT the bytes
/** How long staged bytes live in KV after a successful PUT. */
export const RECEIPT_KV_TTL_SECONDS = 900; // 15 minutes to then consume them
/** FreeAgent's attachment ceiling; the hard cap enforced at the PUT endpoint. */
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

/** KV key for a staged receipt's bytes. Token is `^[0-9a-f]{32}$` (validated). */
export function receiptKey(token: string): string {
  return `receipt:${token}`;
}

/**
 * Build the presigned-upload source, or `undefined` when the deployment is not
 * configured for it (then the upload tools are not registered — provably absent
 * rather than failing at call time, mirroring the Gmail-source gating).
 * Requires the dedicated signing secret AND the KV namespace.
 */
export function presignedUploadSource(env: Env): UploadedReceiptSource | undefined {
  const secret = env.UPLOAD_SIGNING_SECRET;
  const kv = env.RECEIPT_KV;
  const host = env.WORKER_PUBLIC_HOST;
  if (!secret || !kv || !host) return undefined;

  return {
    async prepare() {
      const token = newUploadToken();
      const exp = Math.floor(Date.now() / 1000) + UPLOAD_TTL_SECONDS;
      const sig = await signUpload(secret, token, exp);
      const upload_url = `https://${host}/receipt-upload/${token}?exp=${exp}&sig=${sig}`;
      return {
        upload_url,
        upload_token: token,
        expires_at: new Date(exp * 1000).toISOString(),
        max_bytes: MAX_RECEIPT_BYTES,
      };
    },

    async fetch(uploadToken, filenameHint) {
      const raw = await kv.get(receiptKey(uploadToken), "arrayBuffer");
      if (!raw) {
        throw new Error(
          "No staged receipt for that upload_token — it was never uploaded, has expired, or was already consumed. " +
            "Run freeagent_prepare_receipt_upload again, PUT the file to the new URL, then retry.",
        );
      }
      // Single-use: delete on read so the same token can't be replayed into a
      // second expense. (Not atomic on KV — serial single-tenant use assumed;
      // createExpense's duplicate pre-check is the backstop. Security L-3.)
      await kv.delete(receiptKey(uploadToken));
      return { bytes: new Uint8Array(raw), fileName: filenameHint ?? "" };
    },
  };
}
