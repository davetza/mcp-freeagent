import { describe, it, expect, vi, afterEach } from "vitest";

import { FreeAgentUpstreamError } from "../src/core/client.js";
import { UpdateBankTransactionExplanation } from "../src/core/schemas.js";
import { updateBankTransactionExplanation } from "../src/core/tools/bankTransactions.js";
import { buildToolRegistry, describeTools } from "../src/core/toolRegistry.js";
import type { FreeAgentContext } from "../src/core/context.js";
import type { StoredTokens } from "../src/core/tokenStore.js";

const EXPLANATION_URL = "https://api.freeagent.com/v2/bank_transaction_explanations/4421";
const PENSION_CREDITOR = "https://api.freeagent.com/v2/categories/813";
const PENSION_PERSONAL = "https://api.freeagent.com/v2/categories/350";
const BANK_TXN = "https://api.freeagent.com/v2/bank_transactions/9001";

function freshTokens(): StoredTokens {
  return {
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: new Date(Date.now() + 3_600_000),
  };
}

function makeCtx(): FreeAgentContext {
  return {
    tokenStore: {
      loadTokens: vi.fn(async () => freshTokens()),
      saveTokens: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      describe: () => "test-store",
    } as unknown as FreeAgentContext["tokenStore"],
    oauthConfig: { clientId: "cid", clientSecret: "csec", redirectUri: "http://localhost/cb" },
    logger: { info: () => {}, warn: () => {}, error: () => {} } as unknown as FreeAgentContext["logger"],
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function explanationBody(overrides: Record<string, unknown> = {}) {
  return {
    bank_transaction_explanation: {
      url: EXPLANATION_URL,
      bank_transaction: BANK_TXN,
      category: PENSION_CREDITOR,
      description: "Pension payment",
      marked_for_review: true,
      dated_on: "2026-04-06",
      gross_value: "-500.00",
      ...overrides,
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UpdateBankTransactionExplanation schema", () => {
  const valid = {
    explanation: EXPLANATION_URL,
    category: PENSION_PERSONAL,
  };

  it("accepts a full explanation URL plus a category URL", () => {
    const parsed = UpdateBankTransactionExplanation.parse(valid);
    expect(parsed.category).toBe(PENSION_PERSONAL);
  });

  it("accepts a bare numeric explanation id", () => {
    const parsed = UpdateBankTransactionExplanation.parse({ ...valid, explanation: "4421" });
    expect(parsed.explanation).toBe("4421");
  });

  it("accepts marked_for_review alone (mark reviewed without recoding)", () => {
    const parsed = UpdateBankTransactionExplanation.parse({
      explanation: "4421",
      marked_for_review: false,
    });
    expect(parsed.marked_for_review).toBe(false);
  });

  it("accepts description together with a category recode", () => {
    expect(() =>
      UpdateBankTransactionExplanation.parse({
        ...valid,
        description: "Personal pension contribution",
        marked_for_review: false,
      }),
    ).not.toThrow();
  });

  it("rejects an update with no allowlisted field", () => {
    expect(() => UpdateBankTransactionExplanation.parse({ explanation: "4421" })).toThrow(/at least one/);
  });

  it("rejects amount and date changes (strict allowlist)", () => {
    expect(() => UpdateBankTransactionExplanation.parse({ ...valid, gross_value: "-500.00" })).toThrow();
    expect(() => UpdateBankTransactionExplanation.parse({ ...valid, dated_on: "2026-04-06" })).toThrow();
    expect(() => UpdateBankTransactionExplanation.parse({ ...valid, bank_transaction: BANK_TXN })).toThrow();
  });

  it("rejects a bare category id (must be a category URL)", () => {
    expect(() => UpdateBankTransactionExplanation.parse({ ...valid, category: "350" })).toThrow();
  });

  it("rejects a non-FreeAgent or non-category URL", () => {
    expect(() =>
      UpdateBankTransactionExplanation.parse({
        ...valid,
        category: "https://evil.example.com/v2/categories/350",
      }),
    ).toThrow();
    expect(() =>
      UpdateBankTransactionExplanation.parse({
        ...valid,
        category: "https://api.freeagent.com/v2/users/350",
      }),
    ).toThrow();
  });

  it("rejects an explanation URL for a different resource", () => {
    expect(() =>
      UpdateBankTransactionExplanation.parse({
        ...valid,
        explanation: "https://api.freeagent.com/v2/expenses/4421",
      }),
    ).toThrow();
  });

  it("rejects marked_for_review passed as a string", () => {
    expect(() =>
      UpdateBankTransactionExplanation.parse({ explanation: "4421", marked_for_review: "false" }),
    ).toThrow();
  });
});

describe("updateBankTransactionExplanation", () => {
  it("GETs first, PUTs only the supplied allowlisted fields, and returns before/after", async () => {
    let putBody: { bank_transaction_explanation: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.endsWith("/v2/bank_transaction_explanations/4421") && method === "GET") {
        return jsonResponse(200, explanationBody());
      }
      if (u.endsWith("/v2/bank_transaction_explanations/4421") && method === "PUT") {
        putBody = JSON.parse(String(init?.body));
        return jsonResponse(
          200,
          explanationBody({
            category: PENSION_PERSONAL,
            description: "Personal pension contribution",
            marked_for_review: false,
          }),
        );
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await updateBankTransactionExplanation(makeCtx(), {
      explanation: EXPLANATION_URL,
      category: PENSION_PERSONAL,
      description: "Personal pension contribution",
      marked_for_review: false,
    });

    expect(res.updated).toBe(true);
    expect(res.id).toBe("4421");
    expect(res.url).toBe(EXPLANATION_URL);
    expect(res.applied).toEqual(["category", "description", "marked_for_review"]);
    expect(res.before).toEqual({
      category: PENSION_CREDITOR,
      description: "Pension payment",
      marked_for_review: true,
      dated_on: "2026-04-06",
      gross_value: "-500.00",
      bank_transaction: BANK_TXN,
    });
    expect(res.after.category).toBe(PENSION_PERSONAL);
    expect(res.after.marked_for_review).toBe(false);
    expect(res.after.dated_on).toBe("2026-04-06");
    expect(res.after.gross_value).toBe("-500.00");
    expect(putBody!.bank_transaction_explanation).toEqual({
      category: PENSION_PERSONAL,
      description: "Personal pension contribution",
      marked_for_review: false,
    });
    const methods = fetchMock.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? "GET");
    expect(methods).toEqual(["GET", "PUT"]);
  });

  it("accepts a bare numeric explanation id and sends only category when that is all that changed", async () => {
    let putUrl = "";
    let putBody: { bank_transaction_explanation: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") return jsonResponse(200, explanationBody());
      putUrl = String(url);
      putBody = JSON.parse(String(init?.body));
      return jsonResponse(200, explanationBody({ category: PENSION_PERSONAL }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await updateBankTransactionExplanation(makeCtx(), {
      explanation: "4421",
      category: PENSION_PERSONAL,
    });

    expect(putUrl).toContain("/v2/bank_transaction_explanations/4421");
    expect(Object.keys(putBody!.bank_transaction_explanation)).toEqual(["category"]);
    expect(res.before.category).toBe(PENSION_CREDITOR);
    expect(res.after.category).toBe(PENSION_PERSONAL);
    expect(res.applied).toEqual(["category"]);
  });

  it("does not PUT when the GET fails", async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "PUT") throw new Error("must not PUT when the explanation cannot be read");
      return jsonResponse(404, { errors: { error: { message: "not found" } } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      updateBankTransactionExplanation(makeCtx(), {
        explanation: "4421",
        category: PENSION_PERSONAL,
      }),
    ).rejects.toBeInstanceOf(FreeAgentUpstreamError);

    const puts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PUT");
    expect(puts).toHaveLength(0);
  });

  it("does not PUT when the GET body has no explanation", async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") throw new Error("must not PUT");
      return jsonResponse(200, {});
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      updateBankTransactionExplanation(makeCtx(), { explanation: "4421", marked_for_review: false }),
    ).rejects.toThrow(/no bank_transaction_explanation/);
    expect(fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PUT")).toHaveLength(0);
  });

  it("does not invent after-values or retry when the PUT body has no explanation", async () => {
    let puts = 0;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") return jsonResponse(200, explanationBody());
      puts += 1;
      return jsonResponse(200, {});
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      updateBankTransactionExplanation(makeCtx(), { explanation: "4421", marked_for_review: false }),
    ).rejects.toThrow(/may have been applied/);
    expect(puts).toBe(1);
  });

  it("does not retry the PUT on a 500", async () => {
    let puts = 0;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") return jsonResponse(200, explanationBody());
      puts += 1;
      return jsonResponse(500, { error: "boom" });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      updateBankTransactionExplanation(makeCtx(), {
        explanation: "4421",
        marked_for_review: false,
      }),
    ).rejects.toBeInstanceOf(FreeAgentUpstreamError);
    expect(puts).toBe(1);
  });
});

describe("freeagent_update_bank_transaction_explanation registration", () => {
  const noopAuthorize = async () => ({});

  it("is listed when canWrite is true, including without the receipt-upload source", () => {
    const names = describeTools(buildToolRegistry(makeCtx(), noopAuthorize, { canWrite: true })).map((t) => t.name);
    expect(names).toContain("freeagent_update_bank_transaction_explanation");
  });

  it("is absent when canWrite is false or omitted", () => {
    const off = describeTools(buildToolRegistry(makeCtx(), noopAuthorize, { canWrite: false })).map((t) => t.name);
    const defaults = describeTools(buildToolRegistry(makeCtx(), noopAuthorize)).map((t) => t.name);
    expect(off).not.toContain("freeagent_update_bank_transaction_explanation");
    expect(defaults).not.toContain("freeagent_update_bank_transaction_explanation");
  });

  it("rejects a disallowed field at the tool boundary before any request", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, explanationBody()));
    vi.stubGlobal("fetch", fetchMock);
    const tool = buildToolRegistry(makeCtx(), noopAuthorize, { canWrite: true }).find(
      (t) => t.name === "freeagent_update_bank_transaction_explanation",
    );
    await expect(
      tool!.invoke({ explanation: "4421", category: PENSION_PERSONAL, gross_value: "-1.00" }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
