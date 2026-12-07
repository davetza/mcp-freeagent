import { z, ZodError } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { FreeAgentContext } from "./context.js";
import {
  FreeAgentAuthError,
  FreeAgentNotAuthorizedError,
  FreeAgentRateLimitError,
  FreeAgentUpstreamError,
} from "./client.js";

import {
  ApiGet,
  AttachReceiptToExpenseFromUpload,
  CreateExpense,
  CreateExpenseFromGmail,
  CreateExpenseFromUpload,
  CreateExpenseFromUrl,
  GetProfitAndLoss,
  ListBankTransactions,
  ListContacts,
  ListExpenses,
  ListInvoices,
  ListProjects,
  NoArgs,
  UpdateBankTransactionExplanation,
} from "./schemas.js";

import { freeagentStatus } from "./tools/lifecycle.js";
import { getCompany, listBankAccounts, listContacts, listProjects } from "./tools/resources.js";
import { listBankTransactions, updateBankTransactionExplanation } from "./tools/bankTransactions.js";
import { listInvoices } from "./tools/invoices.js";
import {
  attachReceiptToExpenseFromUpload,
  createExpense,
  createExpenseFromGmail,
  createExpenseFromUpload,
  createExpenseFromUrl,
  listExpenses,
  prepareReceiptUpload,
  type GmailAttachmentSource,
  type UploadedReceiptSource,
} from "./tools/expenses.js";
import { getProfitAndLoss } from "./tools/profitAndLoss.js";
import { apiGetEscape } from "./tools/generic.js";

export interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  invoke: (rawArgs: unknown) => Promise<unknown>;
}

export interface ToolListing {
  name: string;
  description: string;
  inputSchema: object;
}

function tool<TSchema extends z.ZodTypeAny>(def: {
  name: string;
  description: string;
  schema: TSchema;
  handler: (input: z.infer<TSchema>) => Promise<unknown>;
}): ToolDef {
  return {
    name: def.name,
    description: def.description,
    schema: def.schema,
    invoke: async (rawArgs) => {
      const parsed = def.schema.parse(rawArgs ?? {});
      return def.handler(parsed);
    },
  };
}

/**
 * Build the full tool registry for a deployment.
 *
 * The `authorizeHandler` parameter is target-specific:
 *  - Local stdio: runs the browser-mediated OAuth flow synchronously and
 *    returns success + expiry.
 *  - Worker: returns the public /authorize URL the user must visit (and a
 *    short instruction message).
 */
export interface ToolRegistryOptions {
  /**
   * Whether write tools (e.g. freeagent_create_expense) are registered.
   * The local stdio deployment is single-user/trusted → always true. The
   * Worker passes its own decision (see ADR-064 §7: advertised as the
   * `freeagent.write` scope). When false, write tools are not even listed,
   * so the server is provably read-only. Defaults to false (fail-safe).
   */
  canWrite?: boolean;
  /**
   * Server-side source for Gmail attachment bytes (ADR-073). When provided
   * (and canWrite), the `freeagent_create_expense_from_gmail` tool is
   * registered — for receipts that are an email ATTACHMENT with no downloadable
   * link (e.g. Cloudflare's invoice). When absent, that tool is not listed.
   * The local stdio deployment leaves this unset; the Worker wires it to its
   * Gmail API client.
   */
  gmailAttachmentSource?: GmailAttachmentSource;
  /**
   * Server-side source for a presigned receipt UPLOAD — a receipt file the user
   * handed over directly (chat upload / file on disk), with no URL and no Gmail
   * message. When provided (and canWrite), three tools register:
   * freeagent_prepare_receipt_upload, freeagent_create_expense_from_upload, and
   * freeagent_attach_receipt_to_expense. When absent, none are listed (the local
   * stdio deployment leaves this unset; the Worker wires it to its
   * /receipt-upload endpoint + KV). The bytes never enter the model context.
   */
  uploadedReceiptSource?: UploadedReceiptSource;
}

export function buildToolRegistry(
  ctx: FreeAgentContext,
  authorizeHandler: () => Promise<unknown>,
  options: ToolRegistryOptions = {},
): ToolDef[] {
  const tools: ToolDef[] = [
    tool({
      name: "freeagent_status",
      description:
        "Report whether the deployment has valid FreeAgent tokens and when the access token expires. Does not refresh.",
      schema: NoArgs,
      handler: async () => freeagentStatus(ctx),
    }),
    tool({
      name: "freeagent_authorize",
      description:
        "Begin the FreeAgent OAuth flow. On the local stdio deployment this opens a browser and blocks until the callback fires. On the Cloudflare Worker deployment this returns the URL the user must visit in their browser.",
      schema: NoArgs,
      handler: async () => authorizeHandler(),
    }),
    tool({
      name: "freeagent_get_company",
      description:
        "Get the FreeAgent company profile (name, currency, company start date, FreeAgent URL).",
      schema: NoArgs,
      handler: async () => getCompany(ctx),
    }),
    tool({
      name: "freeagent_list_bank_accounts",
      description:
        "List all FreeAgent bank accounts with current balances, types, and currencies. Use the `url` of each account as the `bank_account_id` for freeagent_list_bank_transactions.",
      schema: NoArgs,
      handler: async () => listBankAccounts(ctx),
    }),
    tool({
      name: "freeagent_list_bank_transactions",
      description:
        "List bank transactions for a specific FreeAgent bank account. Default window: last 90 days. Default soft cap: 500 rows (response sets truncated=true if hit). Paginated automatically.",
      schema: ListBankTransactions,
      handler: async (input) => listBankTransactions(ctx, input),
    }),
    tool({
      name: "freeagent_list_invoices",
      description:
        "List FreeAgent invoices filtered by a view (open_or_overdue, paid, draft, etc.). Default view: open_or_overdue. Paginated automatically.",
      schema: ListInvoices,
      handler: async (input) => listInvoices(ctx, input),
    }),
    tool({
      name: "freeagent_list_expenses",
      description:
        "List FreeAgent expense entries. Default window: since the start of the current UK tax year (most recent 6 April). Paginated automatically.",
      schema: ListExpenses,
      handler: async (input) => listExpenses(ctx, input),
    }),
    tool({
      name: "freeagent_list_contacts",
      description:
        "List FreeAgent contacts (clients and suppliers). Useful for 'who haven't I invoiced this month'. Paginated automatically.",
      schema: ListContacts,
      handler: async (input) => listContacts(ctx, input),
    }),
    tool({
      name: "freeagent_list_projects",
      description:
        "List FreeAgent projects, optionally filtered by view (active/completed/cancelled/hidden) or contact URL. Default view: active. Paginated automatically.",
      schema: ListProjects,
      handler: async (input) => listProjects(ctx, input),
    }),
    tool({
      name: "freeagent_get_profit_and_loss",
      description:
        "Fetch the FreeAgent profit-and-loss report for a date range. Default window: since the start of the current UK tax year through today. Single non-paginated response with category breakdowns.",
      schema: GetProfitAndLoss,
      handler: async (input) => getProfitAndLoss(ctx, input),
    }),
    tool({
      name: "freeagent_api_get",
      description:
        "Escape hatch: GET any FreeAgent v2 API path not covered by the dedicated tools. Provide `path` with leading slash and optional query string. GET-only — this escape hatch never writes. (Writes go through dedicated, validated tools such as freeagent_create_expense and freeagent_update_bank_transaction_explanation.)",
      schema: ApiGet,
      handler: async (input) => apiGetEscape(ctx, input),
    }),
  ];

  // Write tools (ADR-064). Only registered when the deployment grants write
  // capability — when not, freeagent_create_expense is absent from tools/list
  // and the server remains provably read-only.
  if (options.canWrite) {
    tools.push(
      tool({
        name: "freeagent_update_bank_transaction_explanation",
        description:
          "Update an EXISTING bank transaction explanation (PUT /v2/bank_transaction_explanations/:id). Use this to recode its category — pass a full category URL such as https://api.freeagent.com/v2/categories/350 (Pension (Personal/Stakeholder)), not a bare id like 350 — and optionally set marked_for_review to false to mark it reviewed. Pass `explanation` as its FreeAgent URL or a bare numeric id. Allowlist is category, description, and marked_for_review only, and at least one of those three is required; amount, date, and every other field are rejected. GETs the explanation first and returns before/after (category, description, marked_for_review, plus dated_on, gross_value, and bank_transaction so you can confirm the amount and date did not change). One-shot: not auto-retried on server or network errors — verify in FreeAgent before retrying. Does not create or delete explanations.",
        schema: UpdateBankTransactionExplanation,
        handler: async (input) => updateBankTransactionExplanation(ctx, input),
      }),
    );
    tools.push(
      tool({
        name: "freeagent_create_expense",
        description:
          "Create an out-of-pocket expense in FreeAgent (POST /v2/expenses). One-shot: it is NOT auto-retried on server/network errors, to avoid double-creating — on such an error, verify in FreeAgent before retrying. Runs a duplicate pre-check (on receipt_reference, else date+gross+category) and refuses to create a duplicate. Provide full FreeAgent `user` and `category` URLs, `dated_on`, and `gross_value` as a SIGNED decimal string — NEGATIVE for a purchase (e.g. '-180.0'). VAT fields are OPTIONAL and omitted by default (lets FreeAgent apply the company's VAT scheme — Flat-Rate-Scheme-safe); set `sales_tax_rate` (e.g. '20.0') only to reclaim input VAT. Optionally attach a receipt inline (base64, ≤5 MB; PDFs use application/x-pdf). Returns the created expense URL/id, or the existing one if a duplicate was found.",
        schema: CreateExpense,
        handler: async (input) => createExpense(ctx, input),
      }),
    );
    tools.push(
      tool({
        name: "freeagent_create_expense_from_url",
        description:
          "Like freeagent_create_expense, but attaches a receipt the SERVER fetches from `attachment_url` — so you pass only the URL, never the file bytes. The Worker fetches it (https only, allowlisted receipt hosts e.g. Stripe, redirects re-validated per hop, ≤5 MB, magic-byte checked), then creates the expense with it attached. Same one-shot/no-double-create + duplicate pre-check as freeagent_create_expense. If the receipt can't be fetched, NO expense is created (book without an attachment via freeagent_create_expense instead). Use this for receipts that expose a downloadable PDF link (Stripe-based vendors: Anthropic, etc.).",
        schema: CreateExpenseFromUrl,
        handler: async (input) => createExpenseFromUrl(ctx, input),
      }),
    );
    // Gmail-attachment receipts (ADR-073): only registered when the deployment
    // supplies a server-side attachment source (the Worker's Gmail API client).
    // Absent on local stdio, so it can't be called without the credentials.
    const gmailSource = options.gmailAttachmentSource;
    if (gmailSource) {
      tools.push(
        tool({
          name: "freeagent_create_expense_from_gmail",
          description:
            "Like freeagent_create_expense, but for a receipt that is an ATTACHMENT on a Gmail message with NO downloadable link (e.g. Cloudflare's monthly invoice PDF). Pass the Gmail `message_id` (the per-message id from the Gmail get_thread tool) — the Worker fetches the attachment bytes server-side via the Gmail API and attaches them; you NEVER pass the file bytes. AUTHORIZATION: the message MUST carry the Gmail label 'Receipts' — the Worker refuses unlabelled messages (fail-closed). If the call fails with a not-labelled error, apply the label via the Gmail MCP's label tools (find or create the 'Receipts' label, then label_message the receipt), and retry — the label is the per-message grant; no other vendor config exists. Optionally pass `attachment_filename` to pick a specific file when the message has several. Same one-shot / no-double-create / duplicate pre-check / receipt-driven-VAT rules as freeagent_create_expense. If the attachment can't be retrieved, NO expense is created. Use this when the receipt has no Stripe/downloadable link (otherwise prefer freeagent_create_expense_from_url).",
          schema: CreateExpenseFromGmail,
          handler: async (input) => createExpenseFromGmail(ctx, input, gmailSource),
        }),
      );
    }

    // Presigned-upload receipts: a file the user handed over directly (chat
    // upload / file on disk) with no URL and no Gmail message. Only registered
    // when the deployment supplies the server-side upload source (the Worker's
    // /receipt-upload endpoint + KV). Absent on local stdio — provably absent
    // rather than failing at call time.
    const uploadSource = options.uploadedReceiptSource;
    if (uploadSource) {
      tools.push(
        tool({
          name: "freeagent_prepare_receipt_upload",
          description:
            "Step 1 of attaching a receipt you were handed DIRECTLY (a chat upload, or a file on disk) — no URL, no Gmail message. Returns a short-lived `upload_url` and `upload_token`. PUT the raw file bytes to `upload_url` (e.g. `curl -sSf -X PUT --data-binary @\"/path/receipt.pdf\" \"<upload_url>\"`) — the bytes go straight from disk to the server, NEVER through the model. Then pass the `upload_token` to freeagent_create_expense_from_upload (new expense) or freeagent_attach_receipt_to_expense (existing expense). The token is single-use and expires in ~15 minutes. Accepts PDF/PNG/JPEG/GIF, ≤5 MB.",
          schema: NoArgs,
          handler: async () => prepareReceiptUpload(uploadSource),
        }),
      );
      tools.push(
        tool({
          name: "freeagent_create_expense_from_upload",
          description:
            "Step 2 (new expense): like freeagent_create_expense, but attaches the receipt you staged via freeagent_prepare_receipt_upload — pass its `upload_token` (after PUTting the bytes), never the file itself. The Worker reads the staged bytes, validates them (magic-byte + ≤5 MB), and books the expense with the receipt attached. Same one-shot / no-double-create / duplicate pre-check / receipt-driven-VAT rules as freeagent_create_expense. If the staged bytes can't be retrieved (token expired / never uploaded / already consumed), NO expense is created. Use this for a receipt handed over directly (chat upload) when there is no Stripe link and no Gmail message.",
          schema: CreateExpenseFromUpload,
          handler: async (input) => createExpenseFromUpload(ctx, input, uploadSource),
        }),
      );
      tools.push(
        tool({
          name: "freeagent_attach_receipt_to_expense",
          description:
            "Attach a staged receipt to an EXISTING expense (for when the receipt arrived AFTER the expense was already booked — no delete/re-book). Pass the `expense` (its FreeAgent URL or numeric id from freeagent_list_expenses) and the `upload_token` from freeagent_prepare_receipt_upload (after PUTting the bytes). The Worker reads+validates the staged bytes and attaches them via PUT /v2/expenses/:id. Single-use token. If the staged bytes can't be retrieved, the expense is left unchanged.",
          schema: AttachReceiptToExpenseFromUpload,
          handler: async (input) => attachReceiptToExpenseFromUpload(ctx, input, uploadSource),
        }),
      );
    }
  }

  return tools;
}

/** MCP-compatible tool descriptions (for tools/list responses). */
export function describeTools(tools: ToolDef[]): ToolListing[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: zodToJsonSchema(t.schema, { target: "openApi3" }) as object,
  }));
}

/** Wrap a tool invocation and convert thrown errors into MCP isError payloads. */
export async function invokeToolAsMcpResult(
  tools: ToolDef[],
  name: string,
  rawArgs: unknown,
  logger: { error: (m: string) => void },
): Promise<{ content: { type: "text"; text: string }[]; isError?: true }> {
  const def = tools.find((t) => t.name === name);
  if (!def) {
    return errorPayload(`Unknown tool: ${name}`);
  }
  try {
    const result = await def.invoke(rawArgs);
    return successPayload(result);
  } catch (err) {
    logger.error(`Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    return classifyError(err);
  }
}

function errorPayload(message: string, hint?: string): { content: { type: "text"; text: string }[]; isError: true } {
  const body: Record<string, string> = { error: message };
  if (hint) body.hint = hint;
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
}

function successPayload(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function classifyError(err: unknown): { content: { type: "text"; text: string }[]; isError: true } {
  if (err instanceof FreeAgentNotAuthorizedError) {
    return errorPayload(err.message, "Run freeagent_authorize to set up access.");
  }
  if (err instanceof FreeAgentAuthError) {
    return errorPayload(err.message, "Run freeagent_authorize to re-authenticate.");
  }
  if (err instanceof FreeAgentRateLimitError) {
    return errorPayload(
      err.message,
      err.retryAfterSeconds
        ? `Wait ${err.retryAfterSeconds} seconds before retrying.`
        : "Wait at least 60 seconds before retrying.",
    );
  }
  if (err instanceof FreeAgentUpstreamError) {
    return errorPayload(err.message);
  }
  if (err instanceof ZodError) {
    return errorPayload(
      `Invalid tool input: ${err.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ")}`,
    );
  }
  if (err instanceof Error) {
    return errorPayload(err.message);
  }
  return errorPayload(String(err));
}
