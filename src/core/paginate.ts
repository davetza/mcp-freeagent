import { apiGet } from "./client.js";
import type { FreeAgentContext } from "./context.js";

const FREEAGENT_MAX_PER_PAGE = 100;
const DEFAULT_HARD_PAGE_CAP = 50;

export interface PaginateOptions {
  /** Soft row cap; default 500. Stops once at least this many rows are collected. */
  maxResults?: number;
  /** Hard page cap; default 50. Defensive against runaway pagination. */
  maxPages?: number;
}

export interface PaginatedResult<TItem> {
  items: TItem[];
  pagesFetched: number;
  truncated: boolean;
}

/**
 * Paginate a FreeAgent list endpoint. Terminates on short page OR maxResults
 * (sets truncated=true so callers can surface a hint to the model).
 */
export async function fetchAllPages<TResponse, TItem>(
  ctx: FreeAgentContext,
  basePath: string,
  extract: (response: TResponse) => TItem[],
  opts: PaginateOptions = {},
): Promise<PaginatedResult<TItem>> {
  const maxResults = opts.maxResults ?? 500;
  const maxPages = opts.maxPages ?? DEFAULT_HARD_PAGE_CAP;

  const items: TItem[] = [];
  let page = 1;
  let pagesFetched = 0;

  while (page <= maxPages) {
    const separator = basePath.includes("?") ? "&" : "?";
    const path = `${basePath}${separator}per_page=${FREEAGENT_MAX_PER_PAGE}&page=${page}`;
    const response = await apiGet<TResponse>(ctx, path);
    pagesFetched += 1;

    const pageItems = extract(response);
    items.push(...pageItems);

    if (pageItems.length < FREEAGENT_MAX_PER_PAGE) {
      return { items, pagesFetched, truncated: false };
    }

    if (items.length >= maxResults) {
      return { items: items.slice(0, maxResults), pagesFetched, truncated: true };
    }

    page += 1;
  }

  return { items: items.slice(0, maxResults), pagesFetched, truncated: true };
}
