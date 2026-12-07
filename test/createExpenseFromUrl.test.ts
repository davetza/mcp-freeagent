import { describe, it, expect, vi, afterEach } from "vitest";

import { createExpenseFromUrl } from "../src/core/tools/expenses.js";
import { ReceiptFetchError } from "../src/core/fetchReceipt.js";
import type { FreeAgentContext } from "../src/core/context.js";
import type { CreateExpenseFromUrlInput } from "../src/core/schemas.js";
import type { StoredTokens } from "../src/core/tokenStore.js";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00]); // %PDF-1.4

function makeCtx(): FreeAgentContext {
  const store = {
    loadTokens: vi.fn(async (): Promise<StoredTokens> => ({
      accessToken: "a",
      refreshToken: "r",
      expiresAt: new Date(Date.now() + 3_600_000),
    })),
    saveTokens: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    describe: () => "test",
  };
  return {
    tokenStore: store as unknown as FreeAgentContext["tokenStore"],
    oauthConfig: { clientId: "c", clientSecret: "s", redirectUri: "http://localhost/cb" },
    logger: { info: () => {}, warn: () => {}, error: () => {} } as unknown as FreeAgentContext["logger"],
  };
}

const baseInput: CreateExpenseFromUrlInput = {
  user: "https://api.freeagent.com/v2/users/123456",
  category: "https://api.freeagent.com/v2/categories/269",
  dated_on: "2026-05-27",
  gross_value: "-180.0",
  sales_tax_rate: "20.0",
  receipt_reference: "2838-5590-7434",
  description: "Anthropic Claude Max",
  attachment_url: "https://pay.stripe.com/invoice/abc/pdf?s=em",
} as CreateExpenseFromUrlInput;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createExpenseFromUrl", () => {
  it("fetches the receipt and creates the expense with it attached", async () => {
    let postBody: { expense: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.startsWith("https://pay.stripe.com/")) {
        return new Response(PDF_BYTES, { status: 200, headers: { "content-type": "application/pdf" } });
      }
      if (u.includes("/v2/expenses") && method === "GET") {
        return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/v2/expenses") && method === "POST") {
        postBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/900", dated_on: "2026-05-27", gross_value: "-180.0" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpenseFromUrl(makeCtx(), baseInput);
    expect(res.created).toBe(true);
    if (res.created) {
      expect(res.id).toBe("900");
      expect(res.attachment_present).toBe(true);
    }
    expect(res.attachment_source_url).toContain("pay.stripe.com");
    // the POST carried an inline attachment with the sniffed (normalised) content type
    const att = postBody!.expense.attachment as Record<string, unknown>;
    expect(att.content_type).toBe("application/x-pdf");
    expect(typeof att.data).toBe("string");
    expect(postBody!.expense.sales_tax_rate).toBe("20.0"); // receipt-driven VAT passed through
  });

  it("returns created:false + attachment_source_url when dedupe finds an existing expense", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.startsWith("https://pay.stripe.com/")) {
        return new Response(PDF_BYTES, { status: 200, headers: { "content-type": "application/pdf" } });
      }
      if (u.includes("/v2/expenses") && method === "GET") {
        return new Response(
          JSON.stringify({
            expenses: [
              { url: "https://api.freeagent.com/v2/expenses/777", receipt_reference: "2838-5590-7434", dated_on: "2026-05-27", gross_value: "-180.0" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/expenses") && method === "POST") throw new Error("must not POST when duplicate exists");
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpenseFromUrl(makeCtx(), baseInput);
    expect(res.created).toBe(false);
    if (!res.created) expect(res.existing_url).toContain("777");
    expect(res.attachment_source_url).toContain("pay.stripe.com"); // receipt was fetched; source still reported
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0);
  });

  it("does NOT create an expense if the receipt URL fails the allowlist", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "POST") {
        throw new Error("must not POST when the receipt fetch fails");
      }
      // any other call (shouldn't happen for an off-allowlist URL) returns empty
      return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createExpenseFromUrl(makeCtx(), { ...baseInput, attachment_url: "https://evil.example.com/x.pdf" }),
    ).rejects.toBeInstanceOf(ReceiptFetchError);
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0); // no expense created
  });
});
