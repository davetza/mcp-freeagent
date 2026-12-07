import { apiGet } from "../client.js";
import type { FreeAgentContext } from "../context.js";
import { todayISO, ukTaxYearStart } from "../dates.js";
import type { GetProfitAndLossInput } from "../schemas.js";

export async function getProfitAndLoss(
  ctx: FreeAgentContext,
  input: GetProfitAndLossInput,
): Promise<Record<string, unknown>> {
  const from = input.from ?? ukTaxYearStart();
  const to = input.to ?? todayISO();
  const params = new URLSearchParams({ from_date: from, to_date: to });
  const path = `/profit_and_loss?${params.toString()}`;
  return await apiGet<Record<string, unknown>>(ctx, path);
}
