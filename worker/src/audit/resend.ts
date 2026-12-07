import type { Env } from "../env.js";
import { consoleLogger } from "../log.js";
import { buildExpenseAuditEmail, type ExpenseAuditData } from "../../../src/core/auditEmail.js";

const RESEND_ENDPOINT = "https://api.resend.com/emails";

/**
 * Send the expense-claim audit email via Resend, server-side (ADR-070 §5).
 *
 * Designed to be handed to `ctx.waitUntil()` — it is FIRE-AND-FORGET and MUST
 * NOT throw: a slow or failed email can never block, fail, or undo a booking
 * (which would risk a double-create on a client retry). Every path is caught
 * and logged; the function always resolves.
 *
 * Skips silently (logs a warning) if RESEND_API_KEY / MAIL_TO are unset, so the
 * write tools keep working before the secret is provisioned.
 *
 * The Resend API key is read from env only and is NEVER logged.
 */
export async function sendExpenseAuditEmail(env: Env, data: ExpenseAuditData): Promise<void> {
  try {
    const apiKey = env.RESEND_API_KEY;
    const from = env.MAIL_FROM;
    const to = (env.MAIL_TO ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (!apiKey || !from || to.length === 0) {
      consoleLogger.warn(
        `audit email skipped: RESEND_API_KEY/MAIL_FROM/MAIL_TO not fully configured (expense ${data.id} still created).`,
      );
      return;
    }

    const { subject, html, text } = buildExpenseAuditEmail(data);

    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to, subject, html, text }),
    });

    if (!res.ok) {
      // Body may carry a Resend error message; cap it and never include the key.
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      consoleLogger.error(`audit email failed: Resend HTTP ${res.status} ${detail}`);
      return;
    }
    consoleLogger.info(`audit email sent for expense ${data.id}.`);
  } catch (err) {
    consoleLogger.error(
      `audit email threw (swallowed — booking unaffected): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
