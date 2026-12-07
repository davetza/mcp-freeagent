import { describe, it, expect, vi, afterEach } from "vitest";

import {
  apiSend,
  FreeAgentAuthError,
  FreeAgentRateLimitError,
  FreeAgentUpstreamError,
} from "../src/core/client.js";
import { createExpense } from "../src/core/tools/expenses.js";
import { buildToolRegistry, describeTools } from "../src/core/toolRegistry.js";
import type { FreeAgentContext } from "../src/core/context.js";
import type { CreateExpenseInput } from "../src/core/schemas.js";
import type { StoredTokens } from "../src/core/tokenStore.js";

/**
 * These tests pin the load-bearing WRITE-SAFETY invariant from ADR-064:
 * a write is attempted AT MOST ONCE, except for a single refresh-and-retry on
 * a 401. Any 429/4xx/5xx/network error is surfaced WITHOUT retry, because a
 * lost-response 5xx could mean the resource was created — a blind retry would
 * double-book. If these break, the no-double-create guarantee is gone.
 */

function freshTokens(): StoredTokens {
  return {
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: new Date(Date.now() + 3_600_000), // fresh → ensureFreshTokens won't refresh
  };
}

function makeCtx(): FreeAgentContext {
  const store = {
    loadTokens: vi.fn(async () => freshTokens()),
    saveTokens: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    describe: () => "test-store",
  };
  return {
    tokenStore: store as unknown as FreeAgentContext["tokenStore"],
    oauthConfig: { clientId: "cid", clientSecret: "csec", redirectUri: "http://localhost/cb" },
    logger: { info: () => {}, warn: () => {}, error: () => {} } as unknown as FreeAgentContext["logger"],
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function expenseCallCount(mock: ReturnType<typeof vi.fn>): number {
  return mock.mock.calls.filter((c) => String(c[0]).includes("/v2/expenses")).length;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("apiSend write-safety invariant (no retry except 401)", () => {
  it("does NOT retry on 500 and throws FreeAgentUpstreamError", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(500, { error: "boom" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiSend(makeCtx(), "POST", "/expenses", { expense: {} })).rejects.toBeInstanceOf(
      FreeAgentUpstreamError,
    );
    expect(expenseCallCount(fetchMock)).toBe(1);
  });

  it("does NOT retry on 429 and throws FreeAgentRateLimitError with Retry-After", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(429, { error: "slow down" }, { "retry-after": "30" }));
    vi.stubGlobal("fetch", fetchMock);

    let caught: unknown;
    try {
      await apiSend(makeCtx(), "POST", "/expenses", { expense: {} });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FreeAgentRateLimitError);
    expect((caught as FreeAgentRateLimitError).retryAfterSeconds).toBe(30);
    expect(expenseCallCount(fetchMock)).toBe(1);
  });

  it("does NOT retry on 422 and preserves the validation body", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(422, { errors: { error: { message: "Validation failed: Category is required" } } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let caught: unknown;
    try {
      await apiSend(makeCtx(), "POST", "/expenses", { expense: {} });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FreeAgentUpstreamError);
    expect((caught as FreeAgentUpstreamError).status).toBe(422);
    expect((caught as FreeAgentUpstreamError).bodyPreview).toContain("Validation failed");
    expect(expenseCallCount(fetchMock)).toBe(1);
  });

  it("does NOT retry on a network error", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiSend(makeCtx(), "POST", "/expenses", { expense: {} })).rejects.toThrow("ECONNRESET");
    expect(expenseCallCount(fetchMock)).toBe(1);
  });

  it("DOES retry exactly once on 401 (pre-processing reject) then succeeds", async () => {
    let expenseCalls = 0;
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("/token_endpoint")) {
        return jsonResponse(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      }
      if (u.includes("/v2/expenses")) {
        expenseCalls += 1;
        if (expenseCalls === 1) return jsonResponse(401, { error: "token expired" });
        return jsonResponse(201, {
          expense: { url: "https://api.freeagent.com/v2/expenses/777", dated_on: "2026-05-27", gross_value: "-180.0" },
        });
      }
      throw new Error(`unexpected url: ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await apiSend<{ expense: { url: string } }>(makeCtx(), "POST", "/expenses", { expense: {} });
    expect(res.expense.url).toContain("/v2/expenses/777");
    expect(expenseCalls).toBe(2); // write hit exactly twice (once + one retry)
    const tokenCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/token_endpoint")).length;
    expect(tokenCalls).toBe(1);
  });

  it("clears tokens and throws FreeAgentAuthError when 401 persists after refresh", async () => {
    const ctx = makeCtx();
    let expenseCalls = 0;
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes("/token_endpoint")) {
        return jsonResponse(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      }
      if (u.includes("/v2/expenses")) {
        expenseCalls += 1;
        return jsonResponse(401, { error: "still expired" });
      }
      throw new Error(`unexpected url: ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiSend(ctx, "POST", "/expenses", { expense: {} })).rejects.toBeInstanceOf(FreeAgentAuthError);
    expect(expenseCalls).toBe(2); // initial + one retry, then give up (no third attempt)
    expect(ctx.tokenStore.clear).toHaveBeenCalledOnce(); // auth-recovery side effect fired
  });
});

describe("write tool registration gate (canWrite)", () => {
  const noopAuthorize = async () => ({});

  it("registers freeagent_create_expense only when canWrite is true", () => {
    const ctx = makeCtx();
    const writeNames = describeTools(buildToolRegistry(ctx, noopAuthorize, { canWrite: true })).map((t) => t.name);
    expect(writeNames).toContain("freeagent_create_expense");
    expect(writeNames).toContain("freeagent_update_bank_transaction_explanation");
  });

  it("omits the write tool (provably read-only) when canWrite is false or default", () => {
    const ctx = makeCtx();
    const offNames = describeTools(buildToolRegistry(ctx, noopAuthorize, { canWrite: false })).map((t) => t.name);
    const defaultNames = describeTools(buildToolRegistry(ctx, noopAuthorize)).map((t) => t.name);
    expect(offNames).not.toContain("freeagent_create_expense");
    expect(defaultNames).not.toContain("freeagent_create_expense"); // fail-safe default
    expect(offNames).not.toContain("freeagent_update_bank_transaction_explanation");
    expect(defaultNames).not.toContain("freeagent_update_bank_transaction_explanation");
  });
});

describe("createExpense duplicate guard + payload shaping", () => {
  const baseInput: CreateExpenseInput = {
    user: "https://api.freeagent.com/v2/users/123456",
    category: "https://api.freeagent.com/v2/categories/269",
    dated_on: "2026-05-27",
    gross_value: "-180.0",
  } as CreateExpenseInput;

  it("refuses to create when a matching receipt_reference already exists (no POST)", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") {
        return jsonResponse(200, {
          expenses: [
            {
              url: "https://api.freeagent.com/v2/expenses/1",
              receipt_reference: "2838-5590-7434",
              dated_on: "2026-05-27",
              gross_value: "-180.0",
              description: "Anthropic",
            },
          ],
        });
      }
      throw new Error(`must not POST when a duplicate exists (got ${method} ${u})`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpense(makeCtx(), { ...baseInput, receipt_reference: "2838-5590-7434" });
    expect(res.created).toBe(false);
    if (res.created === false) {
      expect(res.existing_url).toContain("/v2/expenses/1");
      expect(res.matched_on).toContain("receipt_reference");
    }
  });

  it("falls back to date+gross+category dedupe when no receipt_reference is supplied (no POST)", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") {
        return jsonResponse(200, {
          expenses: [
            {
              url: "https://api.freeagent.com/v2/expenses/2",
              dated_on: "2026-05-27",
              gross_value: "-180.0",
              category: baseInput.category,
            },
          ],
        });
      }
      throw new Error(`must not POST when a duplicate exists (got ${method} ${u})`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpense(makeCtx(), { ...baseInput }); // no receipt_reference
    expect(res.created).toBe(false);
    if (res.created === false) expect(res.matched_on).toContain("dated_on");
  });

  it("creates with a correctly-shaped payload and omits VAT fields when not supplied (FRS-safe)", async () => {
    let postBody: { expense: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") return jsonResponse(200, { expenses: [] });
      if (u.includes("/v2/expenses") && method === "POST") {
        postBody = JSON.parse(String(init?.body));
        return jsonResponse(201, {
          expense: {
            url: "https://api.freeagent.com/v2/expenses/999",
            dated_on: "2026-05-27",
            gross_value: "-180.0",
            category: baseInput.category,
          },
        });
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpense(makeCtx(), { ...baseInput, description: "Anthropic Claude Max" });
    expect(res.created).toBe(true);
    if (res.created === true) expect(res.id).toBe("999");

    expect(postBody).not.toBeNull();
    const exp = postBody!.expense;
    expect(exp.gross_value).toBe("-180.0"); // negative sign preserved, no auto-negation
    expect(exp.user).toContain("/users/123456");
    expect(exp).not.toHaveProperty("sales_tax_rate"); // omitted → FreeAgent applies company VAT scheme
    expect(exp).not.toHaveProperty("sales_tax_value");
    expect(exp).not.toHaveProperty("manual_sales_tax_amount");
  });

  it("passes sales_tax_rate through when explicitly supplied (reclaim path)", async () => {
    let postBody: { expense: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") return jsonResponse(200, { expenses: [] });
      if (u.includes("/v2/expenses") && method === "POST") {
        postBody = JSON.parse(String(init?.body));
        return jsonResponse(201, { expense: { url: "https://api.freeagent.com/v2/expenses/1000" } });
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await createExpense(makeCtx(), { ...baseInput, sales_tax_rate: "20.0" });
    expect(postBody!.expense.sales_tax_rate).toBe("20.0");
  });
});
