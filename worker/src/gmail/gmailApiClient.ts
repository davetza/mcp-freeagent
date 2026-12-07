/**
 * Gmail API attachment source (ADR-073 — replaces the ADR-072 Apps Script
 * bridge, retired 2026-08 after a security review of its public /exec surface).
 *
 * Data path: Gmail API -> Worker -> FreeAgent. The bytes NEVER enter the model
 * context — the model only passes a Gmail message id to
 * `freeagent_create_expense_from_gmail`; the Worker fetches the attachment
 * directly from Google here.
 *
 * SECURITY:
 *  - No inbound endpoint exists. The Worker calls OUT to Google's OAuth token
 *    endpoint + the Gmail REST API using a `gmail.readonly` refresh token minted
 *    from an Internal-type OAuth app on the example.com Workspace. All three
 *    credentials (client id/secret, refresh token) are Worker secrets; the
 *    refresh token is revocable in one click at myaccount.google.com/permissions.
 *  - AUTHORIZATION IS A GMAIL LABEL, enforced fail-closed here: a message is
 *    served ONLY if it carries the receipts label (GMAIL_RECEIPTS_LABEL, default
 *    "Receipts"). The label replaces the old sender allowlist: it is granted
 *    per-message (by the owner or by the agent via the Gmail MCP's label tools),
 *    visible and revocable in the Gmail UI, and needs zero per-vendor config.
 *  - Attachment selection enforces ALLOWED_MIME on BOTH branches — including
 *    the filename-hint branch (the old bridge's hint path bypassed its type
 *    filter; audit finding, 2026-08-02). The core magic-byte sniff + 5 MB cap
 *    in buildAttachmentFromBytes remains the final content floor.
 *  - Access tokens live only in the Authorization header of outbound requests;
 *    nothing secret is ever placed in a URL or logged.
 */
import type { GmailAttachmentSource } from "../../../src/core/tools/expenses.js";
import type { Env } from "../env.js";

/** Mirror of the core content floor (buildAttachmentFromBytes) — pre-checked
 * here from Gmail's declared part size so oversized bytes are never fetched. */
const MAX_BYTES = 5 * 1024 * 1024;

/** Types FreeAgent accepts as receipts; enforced on BOTH selection branches. */
const ALLOWED_MIME = new Set(["application/pdf", "image/png", "image/jpeg", "image/jpg", "image/gif"]);

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

/** Default label name when GMAIL_RECEIPTS_LABEL is unset. */
const DEFAULT_LABEL = "Receipts";

/** Decode base64url (Gmail's attachment encoding) to bytes. */
function base64UrlToBytes(data: string): Uint8Array {
  const b64 = data.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

interface GmailPart {
  filename?: string;
  mimeType?: string;
  headers?: { name: string; value: string }[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

/** Flatten the (possibly nested multipart) payload tree into a part list.
 * Small attachments arrive INLINE as `body.data` with no attachmentId — both
 * shapes are candidates (audit follow-up, 2026-08-02).
 * Parts with Content-Disposition: inline are excluded — they are embedded
 * images (logos, signatures) inside HTML bodies, not receipt attachments. */
function flattenParts(part: GmailPart | undefined, out: GmailPart[] = []): GmailPart[] {
  if (!part) return out;
  if (part.filename && (part.body?.attachmentId || part.body?.data)) {
    const cd = part.headers?.find((h) => h.name.toLowerCase() === "content-disposition")?.value ?? "";
    if (!cd.toLowerCase().startsWith("inline")) out.push(part);
  }
  for (const child of part.parts ?? []) flattenParts(child, out);
  return out;
}

function isAllowedType(part: GmailPart): boolean {
  const mime = (part.mimeType ?? "").toLowerCase().split(";")[0]!.trim();
  if (ALLOWED_MIME.has(mime)) return true;
  // Some senders ship application/octet-stream with a .pdf name; extension is
  // only a selection hint — the core magic-byte sniff is the real gate.
  return /\.(pdf|png|jpe?g|gif)$/i.test(part.filename ?? "");
}

async function googleJson<T>(url: string, init: RequestInit, what: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new Error(`Gmail API unreachable (${what}): ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    // Google error bodies can echo request details; surface only the status.
    throw new Error(`Gmail API ${what} failed: HTTP ${res.status}.`);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`Gmail API ${what} returned a non-JSON response.`);
  }
}

/**
 * Build the Gmail attachment source, or `undefined` when the Google OAuth
 * credentials are not configured (then the gmail tool is not registered —
 * provably absent rather than failing at call time).
 */
export function gmailApiSource(env: Env): GmailAttachmentSource | undefined {
  const clientId = env.GOOGLE_CLIENT_ID;
  const clientSecret = env.GOOGLE_CLIENT_SECRET;
  const refreshToken = env.GOOGLE_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) return undefined;
  const labelName = (env.GMAIL_RECEIPTS_LABEL ?? DEFAULT_LABEL).trim() || DEFAULT_LABEL;

  return {
    async fetch(messageId: string, filenameHint?: string): Promise<{ bytes: Uint8Array; fileName: string }> {
      // 1. Refresh-token grant -> short-lived access token. POST body, never URL.
      const token = await googleJson<{ access_token?: string }>(
        TOKEN_URL,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
            grant_type: "refresh_token",
          }),
        },
        "token exchange",
      );
      if (!token.access_token) {
        throw new Error("Gmail API token exchange returned no access token (refresh token revoked or client changed?).");
      }
      const auth = { authorization: `Bearer ${token.access_token}` };

      // 2. Resolve the receipts label name -> label id.
      const labels = await googleJson<{ labels?: { id: string; name: string }[] }>(
        `${GMAIL_API}/labels`,
        { headers: auth },
        "labels list",
      );
      const label = (labels.labels ?? []).find((l) => l.name.toLowerCase() === labelName.toLowerCase());
      if (!label) {
        throw new Error(
          `Gmail label "${labelName}" does not exist — create it in Gmail (or via the Gmail MCP) before filing receipts.`,
        );
      }

      // 3. Fetch the message; enforce the label FAIL-CLOSED before touching parts.
      const msg = await googleJson<{ labelIds?: string[]; payload?: GmailPart }>(
        `${GMAIL_API}/messages/${encodeURIComponent(messageId)}`,
        { headers: auth },
        "message get",
      );
      if (!(msg.labelIds ?? []).includes(label.id)) {
        throw new Error(
          `Message is not labelled "${labelName}" — apply the label in Gmail (agent: Gmail MCP label_message), then retry. ` +
            `The label is the authorization to serve this message's attachment.`,
        );
      }

      // 4. Select the attachment. ALLOWED_MIME applies on BOTH branches.
      const parts = flattenParts(msg.payload);
      let chosen: GmailPart | undefined;
      if (filenameHint) {
        chosen = parts.find((p) => p.filename === filenameHint);
        if (!chosen) throw new Error(`Attachment not found on message: ${filenameHint}`);
        if (!isAllowedType(chosen)) {
          throw new Error(`Attachment "${filenameHint}" is not a PDF/image — refusing to fetch it as a receipt.`);
        }
      } else {
        chosen = parts.find(isAllowedType);
        if (!chosen) throw new Error("No PDF/image attachment on message.");
      }
      const declaredSize = chosen.body?.size ?? 0;
      if (declaredSize > MAX_BYTES) {
        throw new Error(`Attachment over 5MB: ${declaredSize} bytes.`);
      }

      // 5. Get the attachment bytes (base64url) — either fetched by id, or
      // already inline on the part (small attachments carry no attachmentId).
      let data: string | undefined;
      if (chosen.body?.attachmentId) {
        const att = await googleJson<{ data?: string }>(
          `${GMAIL_API}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(
            chosen.body.attachmentId,
          )}`,
          { headers: auth },
          "attachment get",
        );
        data = att.data;
      } else {
        data = chosen.body?.data;
      }
      if (!data) throw new Error("Gmail API returned no attachment data.");

      return { bytes: base64UrlToBytes(data), fileName: chosen.filename || filenameHint || "receipt.pdf" };
    },
  };
}
