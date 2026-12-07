import { apiGet } from "../client.js";
import type { FreeAgentContext } from "../context.js";
import { fetchAllPages } from "../paginate.js";
import type { ListContactsInput, ListProjectsInput } from "../schemas.js";

interface CompanyResponse {
  company: Record<string, unknown>;
}
interface BankAccountsResponse {
  bank_accounts: Record<string, unknown>[];
}
interface ContactsResponse {
  contacts: Record<string, unknown>[];
}
interface ProjectsResponse {
  projects: Record<string, unknown>[];
}

export async function getCompany(ctx: FreeAgentContext): Promise<Record<string, unknown>> {
  const res = await apiGet<CompanyResponse>(ctx, "/company");
  return res.company;
}

export async function listBankAccounts(ctx: FreeAgentContext): Promise<Record<string, unknown>[]> {
  const result = await fetchAllPages<BankAccountsResponse, Record<string, unknown>>(
    ctx,
    "/bank_accounts",
    (r) => r.bank_accounts,
    { maxResults: 500 },
  );
  return result.items;
}

export async function listContacts(
  ctx: FreeAgentContext,
  input: ListContactsInput,
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  pages_fetched: number;
}> {
  const view = input.view ?? "all";
  const path = `/contacts?view=${view}`;
  const result = await fetchAllPages<ContactsResponse, Record<string, unknown>>(
    ctx,
    path,
    (r) => r.contacts,
    { maxResults: input.max_results ?? 500 },
  );
  return {
    items: result.items,
    truncated: result.truncated,
    pages_fetched: result.pagesFetched,
  };
}

export async function listProjects(
  ctx: FreeAgentContext,
  input: ListProjectsInput,
): Promise<{
  items: Record<string, unknown>[];
  truncated: boolean;
  pages_fetched: number;
}> {
  const view = input.view ?? "active";
  const params = new URLSearchParams({ view });
  if (input.contact) params.set("contact", input.contact);
  const path = `/projects?${params.toString()}`;
  const result = await fetchAllPages<ProjectsResponse, Record<string, unknown>>(
    ctx,
    path,
    (r) => r.projects,
    { maxResults: input.max_results ?? 500 },
  );
  return {
    items: result.items,
    truncated: result.truncated,
    pages_fetched: result.pagesFetched,
  };
}
