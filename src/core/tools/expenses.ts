import { apiSend } from "../client.js";
import type { FreeAgentContext } from "../context.js";
import { buildAttachmentFromBytes, fetchReceiptAttachment, type FetchReceiptOptions } from "../fetchReceipt.js";
import { fetchAllPages } from "../paginate.js";
import { formatISODate, todayISO, ukTaxYearStart } from "../dates.js";
import type {
  AttachReceiptToExpenseFromUploadInput,
  CreateExpenseFromGmailInput,
  CreateExpenseFromUploadInput,
  CreateExpenseFromUrlInput,
  CreateExpenseInput,
  ListExpensesInput,
} from "../schemas.js";

interface ExpensesResponse {
  expenses: Record<string, unknown>[];
}

export async function listExpenses(
  ctx: FreeAgentContext,
  input: ListExpensesInput,
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  pages_fetched: number;
  query: { from: string; to: string };
}> {
  const from = input.from ?? ukTaxYearStart();
  const to = input.to ?? todayISO();
  const params = new URLSearchParams({ from_date: from, to_date: to });
  const path = `/expenses?${params.toString()}`;
  const result = await fetchAllPages<ExpensesResponse, Record<string, unknown>>(
    ctx,
    path,
    (r) => r.expenses,
    { maxResults: input.max_results ?? 500 },
  );
  return {
    items: result.items,
    truncated: result.truncated,
    pages_fetched: result.pagesFetched,
    query: { from, to },
  };
}

// ---------------------------------------------------------------------------
// Write: createExpense (POST /v2/expenses) — ADR-064
// ---------------------------------------------------------------------------

function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return formatISODate(d);
}

/**
 * Pre-create duplicate scan. Because POST /expenses is NOT idempotent and the
 * create path never auto-retries, the only protection against double-booking a
 * re-run is to look for an existing matching expense FIRST.
 *
 * Match strategy (strongest first):
 *  - if a receipt_reference is supplied: any expense in the window whose
 *    receipt_reference equals it, OR whose description contains it.
 *  - otherwise (no reference): same dated_on + same gross_value + same category
 *    (a weaker heuristic — surfaced in `matched_on` so the caller knows).
 * Window: ±31 days around dated_on (a monthly subscription re-run lands here).
 *
 * NOTE: this scan-then-POST is not atomic — two concurrent createExpense calls
 * for the same receipt could both pass the scan and double-book. SERIAL,
 * single-tenant use is assumed (the design context); the audit email is the
 * human backstop. If concurrent automated use ever arrives, move dedupe to a
 * stored marker (KV) keyed on receipt_reference.
 */
async function findDuplicateExpense(
  ctx: FreeAgentContext,
  input: CreateExpenseInput,
): Promise<{ url: string; matched_on: string } | null> {
  const from = addDaysISO(input.dated_on, -31);
  const to = addDaysISO(input.dated_on, 31);
  const path = `/expenses?from_date=${from}&to_date=${to}`;
  const result = await fetchAllPages<ExpensesResponse, Record<string, unknown>>(
    ctx,
    path,
    (r) => r.expenses,
    { maxResults: 1000 },
  );

  const ref = input.receipt_reference?.trim();
  for (const e of result.items) {
    const url = String(e.url ?? "");
    if (!url) continue;
    if (ref) {
      const eRef = String(e.receipt_reference ?? "").trim();
      const eDesc = String(e.description ?? "");
      if (eRef === ref || eDesc.includes(ref)) {
        return { url, matched_on: `receipt_reference "${ref}"` };
      }
    } else if (
      e.dated_on === input.dated_on &&
      String(e.gross_value ?? "") === input.gross_value &&
      String(e.category ?? "") === input.category
    ) {
      return { url, matched_on: "same dated_on + gross_value + category (no receipt_reference supplied)" };
    }
  }
  return null;
}

type CreateExpenseResult =
  | {
      created: false;
      duplicate: true;
      existing_url: string;
      matched_on: string;
      message: string;
    }
  | {
      created: true;
      url: string;
      id: string;
      dated_on: unknown;
      gross_value: unknown;
      sales_tax_rate: unknown;
      sales_tax_value: unknown;
      category: unknown;
      description: unknown;
      attachment_present: boolean;
    };

export async function createExpense(
  ctx: FreeAgentContext,
  input: CreateExpenseInput,
): Promise<CreateExpenseResult> {
  // Idempotency guard #1: refuse if a matching expense already exists.
  const dup = await findDuplicateExpense(ctx, input);
  if (dup) {
    return {
      created: false,
      duplicate: true,
      existing_url: dup.url,
      matched_on: dup.matched_on,
      message:
        "An expense matching this receipt already exists in FreeAgent — not creating a duplicate. " +
        "Delete the existing one first if you really intend to re-create it.",
    };
  }

  // Build the `expense` payload, dropping undefined keys so FreeAgent applies
  // its own defaults (esp. VAT: omitting the rate lets the company VAT scheme
  // — incl. Flat Rate Scheme — apply server-side rather than us computing it).
  const expense: Record<string, unknown> = {
    user: input.user,
    category: input.category,
    dated_on: input.dated_on,
    gross_value: input.gross_value,
  };
  if (input.currency !== undefined) expense.currency = input.currency;
  if (input.description !== undefined) expense.description = input.description;
  if (input.receipt_reference !== undefined) expense.receipt_reference = input.receipt_reference;
  if (input.sales_tax_rate !== undefined) expense.sales_tax_rate = input.sales_tax_rate;
  if (input.sales_tax_value !== undefined) expense.sales_tax_value = input.sales_tax_value;
  if (input.manual_sales_tax_amount !== undefined) expense.manual_sales_tax_amount = input.manual_sales_tax_amount;
  if (input.sales_tax_status !== undefined) expense.sales_tax_status = input.sales_tax_status;
  if (input.project !== undefined) expense.project = input.project;
  if (input.attachment !== undefined) expense.attachment = input.attachment;

  const response = await apiSend<{ expense: Record<string, unknown> }>(
    ctx,
    "POST",
    "/expenses",
    { expense },
  );

  const created = response.expense ?? {};
  const url = String(created.url ?? "");
  return {
    created: true,
    url,
    id: url.split("/").pop() ?? "",
    dated_on: created.dated_on,
    gross_value: created.gross_value,
    sales_tax_rate: created.sales_tax_rate ?? null,
    sales_tax_value: created.sales_tax_value ?? null,
    category: created.category,
    description: created.description,
    attachment_present: input.attachment !== undefined,
  };
}

// ---------------------------------------------------------------------------
// Write: createExpenseFromUrl — fetch the receipt server-side, then create.
// Keeps the model out of the data path for the attachment bytes (ADR-070).
// ---------------------------------------------------------------------------

export async function createExpenseFromUrl(
  ctx: FreeAgentContext,
  input: CreateExpenseFromUrlInput,
  fetchOpts?: Pick<FetchReceiptOptions, "allowlist" | "maxBytes" | "fetchImpl">,
): Promise<CreateExpenseResult & { attachment_source_url: string }> {
  // Fetch FIRST. If the receipt can't be retrieved, we do NOT create an expense
  // — this tool's contract is "book WITH this receipt". (Use freeagent_create_expense
  // if you want to book without an attachment.) A fetch failure throws a typed
  // error that the MCP layer surfaces; no expense is left behind.
  const fetched = await fetchReceiptAttachment(input.attachment_url, {
    fileName: input.attachment_filename,
    ...fetchOpts,
  });

  const { attachment_url: _url, attachment_filename: _name, ...expenseFields } = input;
  const expenseInput = {
    ...expenseFields,
    attachment: {
      data: fetched.data,
      file_name: fetched.file_name,
      content_type: fetched.content_type,
      ...(input.description ? { description: input.description.slice(0, 255) } : {}),
    },
  } as CreateExpenseInput;

  const result = await createExpense(ctx, expenseInput);
  return { ...result, attachment_source_url: fetched.source_url };
}

// ---------------------------------------------------------------------------
// Write: createExpenseFromGmail — receipt is a Gmail ATTACHMENT (no link).
// The bytes are fetched server-side via a trusted, configured source (the
// Gmail API client — ADR-073), so they never enter the model context. The
// model passes only a Gmail message id. Parallels createExpenseFromUrl.
// ---------------------------------------------------------------------------

/**
 * Server-side source of a single Gmail attachment's raw bytes. Implemented by
 * the deployment (the Worker wires this to its Gmail API client, ADR-073);
 * injected so the core stays runtime-agnostic and unit-testable. MUST keep the
 * bytes out of the model — the implementation runs entirely server-side.
 */
export interface GmailAttachmentSource {
  /**
   * Fetch ONE attachment from a Gmail message. `messageId` is the Gmail message
   * id; `filenameHint` optionally disambiguates when a message has several
   * attachments. Throws if the message/attachment can't be found or retrieved.
   */
  fetch(messageId: string, filenameHint?: string): Promise<{ bytes: Uint8Array; fileName: string }>;
}

export async function createExpenseFromGmail(
  ctx: FreeAgentContext,
  input: CreateExpenseFromGmailInput,
  source: GmailAttachmentSource,
): Promise<CreateExpenseResult & { attachment_source: "gmail" }> {
  // Fetch FIRST (book-WITH-attachment contract, like createExpenseFromUrl): if
  // the receipt can't be retrieved we do NOT create an expense — the typed
  // error surfaces and no bare expense is left behind.
  const { gmail_message_id, attachment_filename, ...expenseFields } = input;
  const { bytes, fileName } = await source.fetch(gmail_message_id, attachment_filename);

  // SAME content floor as the URL path: magic-byte sniff + 5 MB cap. A source
  // that returns HTML/junk (or something oversized) is rejected here.
  const att = buildAttachmentFromBytes(bytes, { fileName: attachment_filename ?? fileName });

  const expenseInput = {
    ...expenseFields,
    attachment: {
      data: att.data,
      file_name: att.file_name,
      content_type: att.content_type,
      ...(input.description ? { description: input.description.slice(0, 255) } : {}),
    },
  } as CreateExpenseInput;

  const result = await createExpense(ctx, expenseInput);
  return { ...result, attachment_source: "gmail" };
}


// ---------------------------------------------------------------------------
// Write: createExpenseFromUpload — receipt is a file the user HANDED OVER (a
// chat upload / a file on disk): no URL, no Gmail message. The bytes are staged
// server-side via a presigned upload (freeagent_prepare_receipt_upload → PUT →
// this tool with the upload_token). The Worker reads the staged bytes; the model
// only ever carries an opaque token. Parallels createExpenseFromGmail exactly.
// ---------------------------------------------------------------------------

/**
 * Server-side source for a presigned receipt upload. Implemented by the
 * deployment (the Worker wires this to its /receipt-upload endpoint + KV);
 * injected so core stays runtime-agnostic and unit-testable. MUST keep the
 * bytes out of the model — the implementation runs entirely server-side.
 */
export interface UploadedReceiptSource {
  /** Mint a short-lived, signed capability URL the client PUTs the file to. */
  prepare(): Promise<{
    upload_url: string;
    upload_token: string;
    expires_at: string;
    max_bytes: number;
  }>;
  /**
   * Consume the bytes staged under `uploadToken` (single-use — the source
   * deletes them on read). Throws if the token has no staged bytes (never
   * uploaded, expired, or already consumed).
   */
  fetch(uploadToken: string, filenameHint?: string): Promise<{ bytes: Uint8Array; fileName: string }>;
}

/** Extract the numeric id from an expense URL or a bare numeric id. */
function expenseIdOf(ref: string): string {
  return ref.split("/").pop() ?? ref;
}

export async function prepareReceiptUpload(
  source: UploadedReceiptSource,
): Promise<{ upload_url: string; upload_token: string; expires_at: string; max_bytes: number }> {
  return source.prepare();
}

export async function createExpenseFromUpload(
  ctx: FreeAgentContext,
  input: CreateExpenseFromUploadInput,
  source: UploadedReceiptSource,
): Promise<CreateExpenseResult & { attachment_source: "upload" }> {
  // Fetch FIRST (book-WITH-attachment contract, like the url/gmail paths): if the
  // staged receipt can't be retrieved we do NOT create an expense — the typed
  // error surfaces and no bare expense is left behind.
  const { upload_token, attachment_filename, ...expenseFields } = input;
  const { bytes, fileName } = await source.fetch(upload_token, attachment_filename);

  // SAME content floor as every other path: magic-byte sniff + 5 MB cap.
  const att = buildAttachmentFromBytes(bytes, { fileName: attachment_filename ?? fileName });

  const expenseInput = {
    ...expenseFields,
    attachment: {
      data: att.data,
      file_name: att.file_name,
      content_type: att.content_type,
      ...(input.description ? { description: input.description.slice(0, 255) } : {}),
    },
  } as CreateExpenseInput;

  const result = await createExpense(ctx, expenseInput);
  return { ...result, attachment_source: "upload" };
}

// ---------------------------------------------------------------------------
// Write: attachReceiptToExpenseFromUpload — attach a staged receipt to an
// EXISTING expense (PUT /v2/expenses/:id). For "the receipt arrived after the
// expense was already booked" — no delete/re-book. Same presigned-upload flow.
// ---------------------------------------------------------------------------

export async function attachReceiptToExpenseFromUpload(
  ctx: FreeAgentContext,
  input: AttachReceiptToExpenseFromUploadInput,
  source: UploadedReceiptSource,
): Promise<{ updated: true; url: string; id: string; attachment_present: true }> {
  // Fetch + validate FIRST; only then PUT (so a bad/expired token never issues
  // a write). Attaching is a partial update — we send only the attachment.
  const { bytes, fileName } = await source.fetch(input.upload_token, input.attachment_filename);
  const att = buildAttachmentFromBytes(bytes, { fileName: input.attachment_filename ?? fileName });

  const id = expenseIdOf(input.expense);
  const response = await apiSend<{ expense: Record<string, unknown> }>(
    ctx,
    "PUT",
    `/expenses/${id}`,
    {
      expense: {
        attachment: { data: att.data, file_name: att.file_name, content_type: att.content_type },
      },
    },
  );

  const updated = response.expense ?? {};
  const url = String(updated.url ?? `https://api.freeagent.com/v2/expenses/${id}`);
  return { updated: true, url, id: url.split("/").pop() ?? id, attachment_present: true };
}
