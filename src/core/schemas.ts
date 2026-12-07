import { z } from "zod";

const ISODate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

export const NoArgs = z.object({}).strict();

export const ListBankTransactions = z
  .object({
    bank_account_id: z.union([z.string(), z.number()]).describe(
      "FreeAgent bank account ID (numeric or full URL trailing segment).",
    ),
    from: ISODate.optional().describe("Start date YYYY-MM-DD. Defaults to 90 days ago."),
    to: ISODate.optional().describe("End date YYYY-MM-DD. Defaults to today."),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .describe("Soft row cap; default 500. Response sets truncated=true if hit."),
    max_pages: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Hard page cap; default 50."),
  })
  .strict();

export const ListInvoices = z
  .object({
    view: z
      .enum([
        "all",
        "recent_open_or_overdue",
        "open_or_overdue",
        "draft",
        "scheduled_to_email",
        "thank_you_emails",
        "reminder_emails",
        "long_overdue",
        "open",
        "overdue",
        "paid",
        "cancelled",
        "written_off",
      ])
      .optional()
      .describe("FreeAgent invoice view filter. Defaults to 'open_or_overdue'."),
    max_results: z.number().int().min(1).max(5000).optional(),
  })
  .strict();

export const ListExpenses = z
  .object({
    from: ISODate.optional().describe(
      "Start date YYYY-MM-DD. Defaults to UK tax-year start (most recent 6 April).",
    ),
    to: ISODate.optional().describe("End date YYYY-MM-DD. Defaults to today."),
    max_results: z.number().int().min(1).max(5000).optional(),
  })
  .strict();

export const ListContacts = z
  .object({
    view: z
      .enum(["all", "active", "clients", "suppliers"])
      .optional()
      .describe("Contact view filter. Defaults to 'all'."),
    max_results: z.number().int().min(1).max(5000).optional(),
  })
  .strict();

export const ListProjects = z
  .object({
    view: z
      .enum(["all", "active", "completed", "cancelled", "hidden"])
      .optional()
      .describe("Project view filter. Defaults to 'active'."),
    contact: z.string().optional().describe("FreeAgent contact URL to filter by."),
    max_results: z.number().int().min(1).max(5000).optional(),
  })
  .strict();

export const GetProfitAndLoss = z
  .object({
    from: ISODate.optional().describe(
      "Start date YYYY-MM-DD. Defaults to UK tax-year start.",
    ),
    to: ISODate.optional().describe("End date YYYY-MM-DD. Defaults to today."),
  })
  .strict();

export const ApiGet = z
  .object({
    path: z
      .string()
      .regex(
        /^\/[A-Za-z0-9_\-./?=&,%]+$/,
        "Path must start with '/' and contain only URL-safe characters.",
      )
      // S4 hardening: reject any `..` segment to prevent escape from /v2/ prefix
      // to other paths on api.freeagent.com (e.g. /accounts/* that the token
      // scope may not cover). Defense-in-depth: src/core/client.ts
      // resolveFreeAgentUrl() also concatenates base+path then parses and
      // verifies origin + /v2/ prefix.
      .refine((p) => !p.split(/[?#]/, 1)[0].split("/").includes(".."), {
        message: "Path must not contain '..' segments.",
      })
      .describe(
        "FreeAgent v2 API path with leading slash. Example: '/users/me' or '/invoices?view=paid&from_date=2025-04-06'.",
      ),
  })
  .strict();

// ---------------------------------------------------------------------------
// Write: CreateExpense (POST /v2/expenses)  — see ADR-064
// ---------------------------------------------------------------------------

/** Full FreeAgent v2 resource URL (users / categories / projects). */
const FreeAgentResourceUrl = z
  .string()
  .regex(
    /^https:\/\/api\.freeagent\.com\/v2\/[A-Za-z0-9_\-./]+$/,
    "Must be a full FreeAgent v2 resource URL, e.g. https://api.freeagent.com/v2/categories/269.",
  )
  .refine((u) => !u.split("/").includes(".."), {
    message: "URL must not contain '..' segments.",
  });

/** Signed money string. NEGATIVE = purchase/payment to claimant; POSITIVE = refund. */
const SignedMoney = z
  .string()
  .regex(/^-?\d+(\.\d{1,2})?$/, "Must be a decimal string, e.g. '-180.0' or '30.00'.");

/** Unsigned percent string, e.g. '20.0'. */
const PercentString = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "Must be a percent as a decimal string, e.g. '20.0'.");

/**
 * Inline attachment. FreeAgent requires content_type `application/x-pdf`
 * (NOT `application/pdf`) for PDFs — we normalise that automatically. Decoded
 * size capped at FreeAgent's documented 5 MB limit.
 */
const Attachment = z
  .object({
    data: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, "Must be standard base64 (no 'data:' prefix, no whitespace/newlines).")
      .refine(
        (b64) => {
          const unpadded = b64.replace(/=+$/, "").length;
          const bytes = Math.floor((unpadded * 3) / 4);
          return bytes <= 5 * 1024 * 1024;
        },
        { message: "Decoded attachment exceeds FreeAgent's 5 MB limit." },
      )
      .describe("Base64-encoded file bytes (no 'data:' URI prefix)."),
    file_name: z.string().min(1).max(255).describe("File name including extension."),
    content_type: z
      .string()
      .transform((s) => (s === "application/pdf" ? "application/x-pdf" : s))
      .pipe(z.enum(["image/png", "image/x-png", "image/jpeg", "image/jpg", "image/gif", "application/x-pdf"]))
      .describe("MIME type. 'application/pdf' is auto-normalised to 'application/x-pdf' (FreeAgent's required value). FreeAgent also accepts image/png, image/x-png, image/jpeg, image/jpg, image/gif."),
    description: z.string().max(255).optional(),
  })
  .strict();

/**
 * Shared expense fields. `CreateExpense` adds an inline `attachment`;
 * `CreateExpenseFromUrl` swaps that for an `attachment_url` the SERVER fetches
 * (so the model never carries the bytes — ADR-070).
 */
const ExpenseBase = z.object({
  user: FreeAgentResourceUrl.describe(
    "Full FreeAgent user URL the out-of-pocket expense is reclaimed against, e.g. https://api.freeagent.com/v2/users/123456.",
  ),
  category: FreeAgentResourceUrl.describe(
    "Full FreeAgent category URL, e.g. https://api.freeagent.com/v2/categories/269 (Computer Software).",
  ),
  dated_on: ISODate.describe("Date the expense was incurred (YYYY-MM-DD)."),
  gross_value: SignedMoney.describe(
    "Total amount INCLUDING VAT, as a SIGNED decimal string. NEGATIVE for a purchase / money owed to the claimant (e.g. '-180.0'); POSITIVE for a refund. No auto-negation — pass the sign you intend.",
  ),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "ISO 4217 code, e.g. 'GBP'.")
    .optional()
    .describe("Currency code; defaults to the company's native currency if omitted."),
  description: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe("Free-text description. Include the supplier receipt/invoice reference for traceability."),
  receipt_reference: z
    .string()
    .max(255)
    .optional()
    .describe("Supplier receipt/invoice reference. Also used as the primary duplicate-detection key by the create tool."),
  sales_tax_rate: PercentString.optional().describe(
    "VAT rate percent. OMIT unless the receipt shows a VAT line; set it ONLY to reclaim input VAT at the rate the receipt states.",
  ),
  sales_tax_value: SignedMoney.optional().describe(
    "Explicit VAT amount (same sign as gross_value). Mutually exclusive with sales_tax_rate / manual_sales_tax_amount.",
  ),
  manual_sales_tax_amount: SignedMoney.optional().describe(
    "Manual VAT amount in native currency (for foreign-currency receipts). Mutually exclusive with sales_tax_rate / sales_tax_value.",
  ),
  sales_tax_status: z
    .enum(["TAXABLE", "EXEMPT", "OUT_OF_SCOPE"])
    .optional()
    .describe("VAT status of the purchase."),
  project: FreeAgentResourceUrl.optional().describe("Full FreeAgent project URL to rebill the expense to."),
});

/** At most one VAT field may be set. */
const vatMutualExclusion = (e: {
  sales_tax_rate?: unknown;
  sales_tax_value?: unknown;
  manual_sales_tax_amount?: unknown;
}): boolean =>
  [e.sales_tax_rate, e.sales_tax_value, e.manual_sales_tax_amount].filter((v) => v !== undefined).length <= 1;
const vatMutualExclusionMsg = {
  message: "Provide at most one of sales_tax_rate, sales_tax_value, manual_sales_tax_amount.",
};

export const CreateExpense = ExpenseBase.extend({
  attachment: Attachment.optional().describe("Optional receipt file attached inline to the expense (≤5 MB decoded)."),
})
  .strict()
  .refine(vatMutualExclusion, vatMutualExclusionMsg);

/**
 * Like CreateExpense, but the receipt is supplied as a URL the SERVER fetches
 * (SSRF-guarded, allowlisted hosts only) and attaches inline. Keeps the model
 * out of the data path for the attachment bytes.
 */
export const CreateExpenseFromUrl = ExpenseBase.extend({
  attachment_url: z
    .string()
    .regex(/^https:\/\/[^\s]+$/i, "Must be an https:// URL.")
    .max(2048)
    .describe(
      "https URL of the receipt PDF/image to fetch and attach. Must be on the server's allowlist of receipt hosts (e.g. Stripe). The Worker fetches it server-side — you never pass the bytes.",
    ),
  attachment_filename: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Override the attachment file name. If omitted, derived from the response or URL."),
})
  .strict()
  .refine(vatMutualExclusion, vatMutualExclusionMsg);

/**
 * Like CreateExpense, but the receipt is an ATTACHMENT on a Gmail message (no
 * downloadable link — e.g. Cloudflare's monthly invoice). The Worker fetches
 * the attachment bytes server-side via the Gmail API (ADR-073) and attaches
 * them inline; the message must carry the receipts label (fail-closed). The
 * model passes only the Gmail message id — never the bytes.
 */
export const CreateExpenseFromGmail = ExpenseBase.extend({
  gmail_message_id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/, "Gmail message id (the `id` of the message from the Gmail get_thread tool).")
    .describe(
      "The Gmail message id (the per-message `id` returned by the Gmail get_thread tool) whose PDF/image attachment is the receipt. The Worker fetches the bytes server-side via the Gmail API — you never pass the file. The message must carry the 'Receipts' Gmail label (apply it via the Gmail MCP if missing).",
    ),
  attachment_filename: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe(
      "Optional exact attachment filename to select when the message has more than one attachment (e.g. 'cloudflare-invoice-2026-05-25.pdf'). If omitted, the first PDF/image attachment on the message is used.",
    ),
})
  .strict()
  .refine(vatMutualExclusion, vatMutualExclusionMsg);

/** A 32-hex-char upload token minted by freeagent_prepare_receipt_upload. */
const UploadToken = z
  .string()
  .regex(/^[0-9a-f]{32}$/, "Must be the 32-hex-char upload_token from freeagent_prepare_receipt_upload.");

/**
 * Like CreateExpense, but the receipt is a file the user handed over directly
 * (a chat upload / a file on disk) with no URL and no Gmail message. The bytes
 * are PUT to a presigned URL (from freeagent_prepare_receipt_upload) and staged
 * server-side; here you pass only the resulting `upload_token`. The Worker reads
 * the staged bytes, validates them (magic-byte + 5 MB), and attaches them — the
 * model never carries the file. Parallels CreateExpenseFromGmail.
 */
export const CreateExpenseFromUpload = ExpenseBase.extend({
  upload_token: UploadToken.describe(
    "The 32-hex-char `upload_token` returned by freeagent_prepare_receipt_upload, AFTER you have PUT the file bytes to its upload_url. Single-use.",
  ),
  attachment_filename: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Override the attachment file name (e.g. 'trainline-2026-07-16.pdf'). If omitted, a default based on the sniffed type is used."),
})
  .strict()
  .refine(vatMutualExclusion, vatMutualExclusionMsg);

/** A FreeAgent expense reference: its full v2 URL or a bare numeric id. */
const ExpenseRef = z
  .string()
  .regex(
    /^(?:https:\/\/api\.freeagent\.com\/v2\/expenses\/\d+|\d+)$/,
    "Must be a FreeAgent expense URL (https://api.freeagent.com/v2/expenses/<id>) or a bare numeric id.",
  );

/**
 * Attach a receipt (from a presigned upload) to an EXISTING expense via
 * PUT /v2/expenses/:id. For the "receipt arrived after the expense was already
 * booked" case — no delete/re-book needed. Uses the same upload_token flow as
 * CreateExpenseFromUpload; the Worker reads+validates the staged bytes and PUTs
 * them onto the expense.
 */
export const AttachReceiptToExpenseFromUpload = z
  .object({
    expense: ExpenseRef.describe(
      "The existing expense to attach to: its FreeAgent URL or bare numeric id (from freeagent_list_expenses).",
    ),
    upload_token: UploadToken.describe(
      "The 32-hex-char `upload_token` from freeagent_prepare_receipt_upload, AFTER PUTting the file bytes. Single-use.",
    ),
    attachment_filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe("Override the attachment file name. If omitted, a default based on the sniffed type is used."),
  })
  .strict();

export type ListBankTransactionsInput = z.infer<typeof ListBankTransactions>;
export type ListInvoicesInput = z.infer<typeof ListInvoices>;
export type ListExpensesInput = z.infer<typeof ListExpenses>;
export type ListContactsInput = z.infer<typeof ListContacts>;
export type ListProjectsInput = z.infer<typeof ListProjects>;
export type GetProfitAndLossInput = z.infer<typeof GetProfitAndLoss>;
export type ApiGetInput = z.infer<typeof ApiGet>;
export type CreateExpenseInput = z.infer<typeof CreateExpense>;
export type CreateExpenseFromUrlInput = z.infer<typeof CreateExpenseFromUrl>;
export type CreateExpenseFromGmailInput = z.infer<typeof CreateExpenseFromGmail>;
export type CreateExpenseFromUploadInput = z.infer<typeof CreateExpenseFromUpload>;
export type AttachReceiptToExpenseFromUploadInput = z.infer<typeof AttachReceiptToExpenseFromUpload>;

// ---------------------------------------------------------------------------
// Write: UpdateBankTransactionExplanation (PUT /v2/bank_transaction_explanations/:id)
// Recode an EXISTING explanation (category / description / reviewed flag).
// Amount, date, and every other FreeAgent field are rejected — .strict().
// ---------------------------------------------------------------------------

/** Full FreeAgent category URL. Bare numeric ids are rejected so a category
 * number cannot be confused with an explanation id. */
const FreeAgentCategoryUrl = z
  .string()
  .regex(
    /^https:\/\/api\.freeagent\.com\/v2\/categories\/\d+$/,
    "Must be a full FreeAgent category URL, e.g. https://api.freeagent.com/v2/categories/350.",
  );

/** A bank transaction explanation: its full v2 URL or a bare numeric id. */
const BankTransactionExplanationRef = z
  .string()
  .regex(
    /^(?:https:\/\/api\.freeagent\.com\/v2\/bank_transaction_explanations\/\d+|\d+)$/,
    "Must be a FreeAgent bank transaction explanation URL (https://api.freeagent.com/v2/bank_transaction_explanations/<id>) or a bare numeric id.",
  );

/**
 * Partial update of an existing bank transaction explanation.
 * Allowlist is deliberately narrow: category, description, marked_for_review.
 * gross_value, dated_on, and any other key are rejected by `.strict()`.
 */
export const UpdateBankTransactionExplanation = z
  .object({
    explanation: BankTransactionExplanationRef.describe(
      "The existing bank transaction explanation to update: its FreeAgent URL (https://api.freeagent.com/v2/bank_transaction_explanations/<id>) or a bare numeric id.",
    ),
    category: FreeAgentCategoryUrl.optional().describe(
      "Full FreeAgent category URL to recode this explanation to, e.g. https://api.freeagent.com/v2/categories/350 (Pension (Personal/Stakeholder)). Pass the URL, not a bare category id. Look up ids with freeagent_api_get path /categories. Omit to leave the category unchanged.",
    ),
    description: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe("Replacement free-text description. Omit to leave the existing description unchanged."),
    marked_for_review: z
      .boolean()
      .optional()
      .describe(
        "Set false to mark the explanation reviewed (clears FreeAgent's for-review flag). Set true to flag it for review. Omit to leave unchanged.",
      ),
  })
  .strict()
  .refine(
    (v) => v.category !== undefined || v.description !== undefined || v.marked_for_review !== undefined,
    { message: "Provide at least one of category, description, marked_for_review." },
  );

export type UpdateBankTransactionExplanationInput = z.infer<typeof UpdateBankTransactionExplanation>;
