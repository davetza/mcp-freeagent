import { apiGet } from "../client.js";
import type { FreeAgentContext } from "../context.js";
import type { ApiGetInput } from "../schemas.js";

export async function apiGetEscape(ctx: FreeAgentContext, input: ApiGetInput): Promise<unknown> {
  const path = input.path.startsWith("/") ? input.path : `/${input.path}`;
  return await apiGet<unknown>(ctx, path);
}
