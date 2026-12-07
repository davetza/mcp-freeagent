import { FREEAGENT_API_BASE } from "./config.js";
import type { FreeAgentContext } from "./context.js";
import { refreshAccessToken, RefreshTokenRejectedError } from "./freeagentAuth.js";
import type { StoredTokens } from "./tokenStore.js";

const USER_AGENT = "freeagent-mcp/0.3.0";
const REFRESH_BUFFER_MS = 60 * 1000;

export class FreeAgentNotAuthorizedError extends Error {
  readonly name = "FreeAgentNotAuthorizedError" as const;
  constructor(
    message = "FreeAgent is not authorized. Run `freeagent_authorize` (or visit the authorize URL) to set up access.",
  ) {
    super(message);
  }
}

export class FreeAgentAuthError extends Error {
  readonly name = "FreeAgentAuthError" as const;
}

export class FreeAgentRateLimitError extends Error {
  readonly name = "FreeAgentRateLimitError" as const;
  constructor(
    public readonly retryAfterSeconds: number | null,
    message: string,
  ) {
    super(message);
  }
}

export class FreeAgentUpstreamError extends Error {
  readonly name = "FreeAgentUpstreamError" as const;
  constructor(
    public readonly status: number,
    public readonly bodyPreview: string,
    message: string,
  ) {
    super(message);
  }
}

// Module-global mutex: serializes load-decide-refresh-save across concurrent
// callers within the same process / Worker isolate. Architect Gate 1 finding
// (ADR-031/032 must-fix).
let authMutex: Promise<unknown> = Promise.resolve(null);

function withAuthLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = authMutex.then(() => fn()).catch(async (err) => {
    // Make sure mutex doesn't get stuck on rejection.
    return Promise.reject(err);
  });
  authMutex = next.catch(() => null);
  return next;
}

async function ensureFreshTokens(ctx: FreeAgentContext): Promise<StoredTokens> {
  return withAuthLock(async () => {
    const current = await ctx.tokenStore.loadTokens();
    if (!current) {
      throw new FreeAgentNotAuthorizedError();
    }

    const msUntilExpiry = current.expiresAt.getTime() - Date.now();
    if (msUntilExpiry > REFRESH_BUFFER_MS) {
      return current;
    }

    ctx.logger.info(
      `Access token expires in ${Math.round(msUntilExpiry / 1000)}s; refreshing pre-emptively.`,
    );
    try {
      const next = await refreshAccessToken(ctx.oauthConfig, current.refreshToken);
      await ctx.tokenStore.saveTokens(next);
      return next;
    } catch (err) {
      if (err instanceof RefreshTokenRejectedError) {
        await ctx.tokenStore.clear();
        throw new FreeAgentAuthError(
          "Refresh token was rejected by FreeAgent. Tokens cleared. Run `freeagent_authorize` again.",
        );
      }
      throw err;
    }
  });
}

async function forceRefresh(ctx: FreeAgentContext): Promise<StoredTokens> {
  return withAuthLock(async () => {
    const current = await ctx.tokenStore.loadTokens();
    if (!current) {
      throw new FreeAgentNotAuthorizedError();
    }
    try {
      const next = await refreshAccessToken(ctx.oauthConfig, current.refreshToken);
      await ctx.tokenStore.saveTokens(next);
      return next;
    } catch (err) {
      if (err instanceof RefreshTokenRejectedError) {
        await ctx.tokenStore.clear();
        throw new FreeAgentAuthError(
          "Refresh token was rejected by FreeAgent. Tokens cleared. Run `freeagent_authorize` again.",
        );
      }
      throw err;
    }
  });
}

interface RawApiResult<T> {
  status: number;
  data?: T;
  bodyText: string;
  headers: Headers;
}

/**
 * Resolve a tool-supplied path (e.g. "/company", "/invoices?view=paid") to a
 * fully-qualified FreeAgent v2 URL, with traversal/SSRF containment.
 *
 * S4 defense-in-depth: string-concatenate the base (which INCLUDES /v2) with
 * the leading-slash path FIRST, THEN parse with new URL() so traversal
 * sequences normalize away, THEN verify the result stayed on
 * api.freeagent.com/v2/*.
 *
 * IMPORTANT: do NOT use `new URL(path, base)` — a root-absolute path like
 * "/company" resolves from the host root, DISCARDING the /v2 base path
 * (→ https://api.freeagent.com/company), which broke every legitimate call
 * (the S4 regression). Concatenate-then-parse preserves /v2 while collapsing `..`:
 *   "/v2" + "/../company"  → parsed → "/company"   → prefix check fails ✓
 *   "/v2" + "/company"     → parsed → "/v2/company" → passes ✓
 * The origin guard is load-bearing (blocks any host-switch); the /v2/ prefix
 * check is secondary; the Zod schema rejects `..` upstream as a third line.
 * (architect-verified against 8 traversal/SSRF cases, 2026-05-22.)
 *
 * Exported for unit testing — this is the exact logic the S4 regression broke.
 */
export function resolveFreeAgentUrl(path: string): URL {
  if (!path.startsWith("/")) {
    throw new Error(`Path must start with '/'; got: ${path}`);
  }
  const resolved = new URL(`${FREEAGENT_API_BASE}${path}`);
  if (resolved.origin !== "https://api.freeagent.com") {
    throw new Error(`Resolved URL escaped FreeAgent origin: ${resolved.origin}`);
  }
  if (!resolved.pathname.startsWith("/v2/")) {
    throw new Error(`Resolved path escaped /v2/ prefix: ${resolved.pathname}`);
  }
  return resolved;
}

async function executeOnce<T>(path: string, token: string): Promise<RawApiResult<T>> {
  const resolved = resolveFreeAgentUrl(path);
  const response = await fetch(resolved.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
  });
  const bodyText = await response.text();
  let data: T | undefined;
  if (bodyText.length > 0 && response.headers.get("content-type")?.includes("application/json")) {
    try {
      data = JSON.parse(bodyText) as T;
    } catch {
      /* surface as upstream error below */
    }
  }
  return { status: response.status, data, bodyText, headers: response.headers };
}

/**
 * GET a FreeAgent v2 API path. Handles:
 *  - pre-emptive refresh when within REFRESH_BUFFER_MS of expiry
 *  - reactive refresh-and-retry once on 401
 *  - discriminated 429 / 5xx / auth error surfaces
 */
export async function apiGet<T>(ctx: FreeAgentContext, path: string): Promise<T> {
  const tokens = await ensureFreshTokens(ctx);

  let result = await executeOnce<T>(path, tokens.accessToken);

  if (result.status === 401) {
    ctx.logger.warn(`401 from ${path}; refreshing and retrying once.`);
    const refreshed = await forceRefresh(ctx);
    result = await executeOnce<T>(path, refreshed.accessToken);
    if (result.status === 401) {
      await ctx.tokenStore.clear();
      throw new FreeAgentAuthError(
        "Authorization failed after token refresh. Tokens cleared. Run `freeagent_authorize`.",
      );
    }
  }

  if (result.status === 429) {
    const retryAfter = result.headers.get("retry-after");
    const seconds = retryAfter ? Number.parseInt(retryAfter, 10) : null;
    throw new FreeAgentRateLimitError(
      Number.isFinite(seconds as number) ? (seconds as number) : null,
      `FreeAgent rate-limit (429). ${retryAfter ? `Retry after ${retryAfter}s.` : "No Retry-After header."}`,
    );
  }

  if (result.status >= 500) {
    throw new FreeAgentUpstreamError(
      result.status,
      result.bodyText.slice(0, 300),
      `FreeAgent upstream error ${result.status}.`,
    );
  }

  if (result.status < 200 || result.status >= 300) {
    throw new FreeAgentUpstreamError(
      result.status,
      result.bodyText.slice(0, 300),
      `FreeAgent API error ${result.status}: ${result.bodyText.slice(0, 200)}`,
    );
  }

  if (!result.data) {
    throw new FreeAgentUpstreamError(
      result.status,
      result.bodyText.slice(0, 300),
      "FreeAgent returned non-JSON or empty body where JSON was expected.",
    );
  }

  return result.data;
}

/**
 * Issue a single write (POST/PUT/DELETE) request. Mirror of `executeOnce` but
 * parameterised on method + JSON body and sending Content-Type: application/json.
 * Deliberately a SEPARATE function from the GET path so the working read path
 * is never touched by write changes (ADR-064).
 */
async function executeWriteOnce<T>(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  token: string,
  body: unknown,
): Promise<RawApiResult<T>> {
  const resolved = resolveFreeAgentUrl(path);
  const response = await fetch(resolved.toString(), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const bodyText = await response.text();
  let data: T | undefined;
  if (bodyText.length > 0 && response.headers.get("content-type")?.includes("application/json")) {
    try {
      data = JSON.parse(bodyText) as T;
    } catch {
      /* surface as upstream error below */
    }
  }
  return { status: response.status, data, bodyText, headers: response.headers };
}

/**
 * Send a write (POST/PUT/DELETE) to a FreeAgent v2 API path.
 *
 * WRITE-SAFETY INVARIANT (load-bearing — see ADR-064 and writeNoRetry tests):
 * a write is attempted AT MOST ONCE, with the SOLE exception of a single
 * refresh-and-retry on a 401. A 401 means the request was rejected at the auth
 * layer BEFORE FreeAgent processed it, so retrying after refresh cannot
 * double-create. EVERY other outcome — 429, 4xx (incl. 422 validation), 5xx,
 * or a thrown network error — is surfaced WITHOUT retry, because a 5xx/timeout
 * may mean the resource WAS created but the response was lost; a blind retry
 * would create a duplicate. Callers must tell the user to verify in FreeAgent
 * rather than auto-retry.
 *
 * Do NOT add retry/backoff here. Do NOT route writes through `apiGet`.
 */
export async function apiSend<T>(
  ctx: FreeAgentContext,
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body: unknown,
): Promise<T> {
  const tokens = await ensureFreshTokens(ctx);

  // First (and, for non-401 outcomes, only) attempt.
  let result = await executeWriteOnce<T>(method, path, tokens.accessToken, body);

  if (result.status === 401) {
    // Pre-processing rejection — the write did not reach FreeAgent's domain
    // logic, so a single refresh-and-retry is safe (cannot double-create).
    ctx.logger.warn(`401 from ${method} ${path}; refreshing and retrying once (pre-processing reject — safe).`);
    const refreshed = await forceRefresh(ctx);
    result = await executeWriteOnce<T>(method, path, refreshed.accessToken, body);
    if (result.status === 401) {
      await ctx.tokenStore.clear();
      throw new FreeAgentAuthError(
        "Authorization failed after token refresh. Tokens cleared. Run `freeagent_authorize`.",
      );
    }
  }

  if (result.status === 429) {
    const retryAfter = result.headers.get("retry-after");
    const seconds = retryAfter ? Number.parseInt(retryAfter, 10) : null;
    throw new FreeAgentRateLimitError(
      Number.isFinite(seconds as number) ? (seconds as number) : null,
      `FreeAgent rate-limit (429) on ${method} ${path}. NOT retried (write safety). ${
        retryAfter ? `Retry after ${retryAfter}s.` : "No Retry-After header."
      }`,
    );
  }

  if (result.status >= 500) {
    throw new FreeAgentUpstreamError(
      result.status,
      result.bodyText.slice(0, 800),
      `FreeAgent upstream error ${result.status} on ${method} ${path}. NOT retried — the write may or may not have completed; verify in FreeAgent before retrying.`,
    );
  }

  if (result.status < 200 || result.status >= 300) {
    // 4xx incl. 422 validation. bodyPreview widened to 800 chars so the full
    // FreeAgent validation message survives into the MCP error payload.
    throw new FreeAgentUpstreamError(
      result.status,
      result.bodyText.slice(0, 800),
      `FreeAgent API error ${result.status} on ${method} ${path}: ${result.bodyText.slice(0, 400)}`,
    );
  }

  // 2xx. POST/PUT return the entity as JSON (201 for create). DELETE may be
  // 200/204 with an empty body.
  if (result.data === undefined && method !== "DELETE") {
    throw new FreeAgentUpstreamError(
      result.status,
      result.bodyText.slice(0, 800),
      `FreeAgent returned ${result.status} with no/again-non-JSON body where the entity was expected.`,
    );
  }

  return result.data as T;
}

/** Read-only token status. Does not refresh, does not throw on missing tokens. */
export async function peekTokenStatus(
  ctx: FreeAgentContext,
): Promise<{ authorized: boolean; expiresAt: Date | null; storeDescription: string }> {
  const tokens = await ctx.tokenStore.loadTokens();
  if (!tokens) {
    return { authorized: false, expiresAt: null, storeDescription: ctx.tokenStore.describe() };
  }
  return {
    authorized: true,
    expiresAt: tokens.expiresAt,
    storeDescription: ctx.tokenStore.describe(),
  };
}
