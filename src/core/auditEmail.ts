/**
 * Pure builder for the expense-claim audit email (subject + HTML + plaintext).
 *
 * Transport-agnostic and side-effect-free so it can be unit-tested and reused.
 * The Worker's audit/resend.ts calls this then POSTs to Resend. ADR-070 §5:
 * the Worker sends the audit email fire-and-forget after a successful create,
 * so a booking from anywhere (incl. iPhone, Mac off) produces an audit trail.
 *
 * SECURITY: receipt-derived strings (description) are attacker-influenced, so
 * EVERY dynamic value is HTML-escaped before it enters the HTML body.
 */

export interface ExpenseAuditData {
  /** Tool that created it (for provenance in the email footer). */
  tool: string;
  /** FreeAgent expense API URL. */
  url: string;
  id: string;
  dated_on: string;
  /** Signed gross, e.g. "-180.0" (negative = purchase). */
  gross_value: string;
  sales_tax_rate?: string | null;
  /** Signed VAT, e.g. "-30.0". */
  sales_tax_value?: string | null;
  /** FreeAgent category API URL. */
  category?: string;
  description?: string;
  receipt_reference?: string;
  attachment_present?: boolean;
  /** Set when the receipt was fetched from a URL (create_expense_from_url). */
  attachment_source_url?: string;
  currency?: string;
}

const INK = "#1d1d1f";
const MUTED = "#6e6e73";
const LINE = "#e5e5ea";
const OK = "#1a7f37";
const WARN = "#9a6700";
const PAGE_BG = "#f5f5f7";
const CARD_BG = "#ffffff";

export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CURRENCY_SYMBOL: Record<string, string> = { GBP: "£", USD: "$", EUR: "€" };

/** Format a signed money string as a positive display amount, e.g. "-180.0" → "£180.00". */
function money(signed: string | null | undefined, currency = "GBP"): string {
  if (signed == null || signed === "") return "—";
  const n = Math.abs(Number(signed));
  if (!Number.isFinite(n)) return "—";
  const sym = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  return `${sym}${n.toFixed(2)}`;
}

/** Trailing path segment of a FreeAgent resource URL, e.g. ".../categories/269" → "269". */
function lastSegment(url: string | undefined): string {
  if (!url) return "";
  return url.split("/").filter(Boolean).pop() ?? "";
}

export interface BuiltEmail {
  subject: string;
  html: string;
  text: string;
}

export function buildExpenseAuditEmail(d: ExpenseAuditData): BuiltEmail {
  const currency = d.currency ?? "GBP";
  const gross = money(d.gross_value, currency);
  const vatAmount = d.sales_tax_value != null ? money(d.sales_tax_value, currency) : null;
  const netNum =
    Number.isFinite(Number(d.gross_value)) && d.sales_tax_value != null && Number.isFinite(Number(d.sales_tax_value))
      ? Math.abs(Number(d.gross_value)) - Math.abs(Number(d.sales_tax_value))
      : null;
  const net = netNum != null ? money(String(netNum), currency) : null;

  // Normalise the rate for display: "20.0" → "20", "2.5" → "2.5".
  const rateDisplay = d.sales_tax_rate && Number.isFinite(Number(d.sales_tax_rate))
    ? String(Number(d.sales_tax_rate))
    : d.sales_tax_rate ?? "";
  const vatTreatment = d.sales_tax_rate
    ? `VAT reclaimed at ${escapeHtml(rateDisplay)}%${vatAmount ? ` (${vatAmount})` : ""}`
    : "No VAT reclaimed";

  const desc = d.description?.trim() || "Expense";
  const catCode = lastSegment(d.category);
  const attachLine = d.attachment_present
    ? d.attachment_source_url
      ? "✓ Receipt fetched from the supplier link and attached"
      : "✓ Receipt attached"
    : "⚠ No receipt attached — add one in FreeAgent";
  const attachColor = d.attachment_present ? OK : WARN;

  const subject = `[DT5] Expense booked · ${gross} · ${d.dated_on}`;

  const row = (label: string, value: string, color = INK, strong = false): string =>
    `<tr><td style="padding:3px 0;color:${MUTED};font-size:13px;width:40%;vertical-align:top;">${escapeHtml(label)}</td>` +
    `<td style="padding:3px 0;color:${color};font-size:13px;font-weight:${strong ? "600" : "400"};vertical-align:top;">${value}</td></tr>`;

  const rows = [
    row("Date", escapeHtml(d.dated_on)),
    row("Gross", escapeHtml(gross), INK, true),
    net ? row("Net", escapeHtml(net)) : "",
    vatAmount ? row("VAT", escapeHtml(vatAmount)) : "",
    row("VAT treatment", vatTreatment),
    row("Category", catCode ? `Code ${escapeHtml(catCode)}` : "—"),
    d.receipt_reference ? row("Reference", escapeHtml(d.receipt_reference)) : "",
    row("Receipt", `<span style="color:${attachColor};">${escapeHtml(attachLine)}</span>`),
    row("FreeAgent", `Expense #${escapeHtml(d.id)}`),
  ].join("");

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:${PAGE_BG};background:${PAGE_BG};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${PAGE_BG}" style="background-color:${PAGE_BG};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
  <tr><td style="padding:0 4px 12px 4px;">
    <div style="font-size:20px;font-weight:600;color:${INK};">Expense booked</div>
    <div style="font-size:13px;color:${MUTED};margin-top:4px;">DT5 Consulting Ltd · auto-filed from a receipt</div>
  </td></tr>
  <tr><td>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:10px;background-color:${CARD_BG};background:${CARD_BG};">
      <tr><td style="padding:16px 18px;">
        <div style="font-size:13px;font-weight:600;color:${OK};margin-bottom:2px;">✓ Booked</div>
        <div style="font-size:16px;font-weight:600;color:${INK};margin-bottom:10px;">${escapeHtml(desc)}</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
      </td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:10px 4px 0 4px;">
    <div style="font-size:12px;color:${MUTED};line-height:1.5;">
      Something look wrong? Open the expense in FreeAgent and edit or delete it, then tell me.
      Created automatically from a receipt; no money is moved.
    </div>
  </td></tr>
</table>
</td></tr></table></body></html>`;

  const text = [
    `Expense booked — DT5 Consulting Ltd`,
    ``,
    `✓ ${desc}`,
    `   Date: ${d.dated_on}`,
    `   Gross ${gross}${net ? `  Net ${net}` : ""}${vatAmount ? `  VAT ${vatAmount}` : ""}`,
    `   VAT treatment: ${d.sales_tax_rate ? `VAT reclaimed at ${rateDisplay}%` : "No VAT reclaimed"}`,
    `   Category: ${catCode ? `code ${catCode}` : "—"}`,
    d.receipt_reference ? `   Reference: ${d.receipt_reference}` : "",
    `   Receipt: ${d.attachment_present ? "attached" : "NONE attached — add one in FreeAgent"}`,
    `   FreeAgent expense #${d.id}`,
    ``,
    `Something wrong? Edit/delete it in FreeAgent and tell me. No money is moved.`,
  ]
    .filter((l) => l !== "")
    .join("\n");

  return { subject, html, text };
}
