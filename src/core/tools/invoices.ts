import type { FreeAgentContext } from "../context.js";
import { fetchAllPages } from "../paginate.js";
import type { ListInvoicesInput } from "../schemas.js";

interface InvoicesResponse {
  invoices: Record<string, unknown>[];
}

export async function listInvoices(
  ctx: FreeAgentContext,
  input: ListInvoicesInput,
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  pages_fetched: number;
  view: string;
}> {
  const view = input.view ?? "open_or_overdue";
  const path = `/invoices?view=${view}`;
  const result = await fetchAllPages<InvoicesResponse, Record<string, unknown>>(
    ctx,
    path,
    (r) => r.invoices,
    { maxResults: input.max_results ?? 500 },
  );
  return {
    items: result.items,
    truncated: result.truncated,
    pages_fetched: result.pagesFetched,
    view,
  };
}
