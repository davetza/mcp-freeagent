import { apiGet, apiSend, FreeAgentUpstreamError } from "../client.js";
import type { FreeAgentContext } from "../context.js";
import { fetchAllPages } from "../paginate.js";
import { daysAgo, todayISO } from "../dates.js";
import type { ListBankTransactionsInput, UpdateBankTransactionExplanationInput } from "../schemas.js";

interface BankTransactionsResponse {
  bank_transactions: Record<string, unknown>[];
}

function normalizeBankAccountId(input: string | number): string {
  const s = String(input);
  return s.includes("/") ? (s.split("/").pop() ?? s) : s;
}

export async function listBankTransactions(
  ctx: FreeAgentContext,
  input: ListBankTransactionsInput,
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  pages_fetched: number;
  query: { bank_account_id: string; from: string; to: string };
}> {
  const id = normalizeBankAccountId(input.bank_account_id);
  const from = input.from ?? daysAgo(90);
  const to = input.to ?? todayISO();

  const params = new URLSearchParams({
    bank_account: id,
    from_date: from,
    to_date: to,
  });
  const path = `/bank_transactions?${params.toString()}`;

  const result = await fetchAllPages<BankTransactionsResponse, Record<string, unknown>>(
    ctx,
    path,
    (r) => r.bank_transactions,
    { maxResults: input.max_results ?? 500, maxPages: input.max_pages },
  );

  return {
    items: result.items,
    truncated: result.truncated,
    pages_fetched: result.pagesFetched,
    query: { bank_account_id: id, from, to },
  };
}

// ---------------------------------------------------------------------------
// Write: updateBankTransactionExplanation
// PUT /v2/bank_transaction_explanations/:id
//
// GET first so the caller sees the pre-change values, then PUT only the
// allowlisted fields the caller supplied. apiSend is one-shot (no retry
// except a single 401 refresh). A GET failure throws before any write.
// ---------------------------------------------------------------------------

export interface BankTransactionExplanationSnapshot {
  category: unknown;
  description: unknown;
  marked_for_review: unknown;
  dated_on: unknown;
  gross_value: unknown;
  bank_transaction: unknown;
}

function explanationIdOf(ref: string): string {
  return ref.split("/").pop() ?? ref;
}

function snapshotOf(entity: Record<string, unknown>): BankTransactionExplanationSnapshot {
  return {
    category: entity.category ?? null,
    description: entity.description ?? null,
    marked_for_review: entity.marked_for_review ?? null,
    dated_on: entity.dated_on ?? null,
    gross_value: entity.gross_value ?? null,
    bank_transaction: entity.bank_transaction ?? null,
  };
}

export async function updateBankTransactionExplanation(
  ctx: FreeAgentContext,
  input: UpdateBankTransactionExplanationInput,
): Promise<{
  updated: true;
  url: string;
  id: string;
  applied: string[];
  before: BankTransactionExplanationSnapshot;
  after: BankTransactionExplanationSnapshot;
}> {
  const id = explanationIdOf(input.explanation);

  // Read first. A 404/4xx/5xx here throws and no PUT is issued.
  const beforeRes = await apiGet<{ bank_transaction_explanation?: Record<string, unknown> }>(
    ctx,
    `/bank_transaction_explanations/${id}`,
  );
  const beforeEntity = beforeRes.bank_transaction_explanation;
  if (!beforeEntity || typeof beforeEntity !== "object") {
    throw new FreeAgentUpstreamError(
      200,
      JSON.stringify(beforeRes).slice(0, 300),
      `FreeAgent GET /bank_transaction_explanations/${id} returned no bank_transaction_explanation. Not updating.`,
    );
  }

  // Partial update: send only the allowlisted fields the caller set.
  const patch: Record<string, unknown> = {};
  if (input.category !== undefined) patch.category = input.category;
  if (input.description !== undefined) patch.description = input.description;
  if (input.marked_for_review !== undefined) patch.marked_for_review = input.marked_for_review;

  const afterRes = await apiSend<{ bank_transaction_explanation?: Record<string, unknown> }>(
    ctx,
    "PUT",
    `/bank_transaction_explanations/${id}`,
    { bank_transaction_explanation: patch },
  );
  const afterEntity = afterRes.bank_transaction_explanation;
  if (!afterEntity || typeof afterEntity !== "object") {
    // The PUT already went out (one-shot). Do not invent after-values and do not retry.
    throw new FreeAgentUpstreamError(
      200,
      JSON.stringify(afterRes).slice(0, 300),
      `FreeAgent PUT /bank_transaction_explanations/${id} returned no bank_transaction_explanation. The update may have been applied — verify in FreeAgent before retrying.`,
    );
  }
  const url = String(
    afterEntity.url ?? beforeEntity.url ?? `https://api.freeagent.com/v2/bank_transaction_explanations/${id}`,
  );

  return {
    updated: true,
    url,
    id: url.split("/").pop() ?? id,
    applied: Object.keys(patch),
    before: snapshotOf(beforeEntity),
    after: snapshotOf(afterEntity),
  };
}
