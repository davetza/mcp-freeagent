import { describe, it, expect, vi, afterEach } from "vitest";

import {
  createExpenseFromUpload,
  attachReceiptToExpenseFromUpload,
  type UploadedReceiptSource,
} from "../src/core/tools/expenses.js";
import { ReceiptFetchError } from "../src/core/fetchReceipt.js";
import type { FreeAgentContext } from "../src/core/context.js";
import type {
  AttachReceiptToExpenseFromUploadInput,
  CreateExpenseFromUploadInput,
} from "../src/core/schemas.js";
import type { StoredTokens } from "../src/core/tokenStore.js";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00]); // %PDF-1.4
const NOT_A_PDF = new TextEncoder().encode("<html>not a pdf</html>");
const TOKEN = "0123456789abcdef0123456789abcdef"; // gitleaks:allow — dummy 32-hex test fixture, not a secret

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

const baseInput: CreateExpenseFromUploadInput = {
  user: "https://api.freeagent.com/v2/users/123456",
  category: "https://api.freeagent.com/v2/categories/269",
  dated_on: "2026-07-16",
  gross_value: "-42.5",
  currency: "GBP",
  receipt_reference: "TR-625944892200",
  description: "Trainline TR-625944892200",
  upload_token: TOKEN,
} as CreateExpenseFromUploadInput;

/** A source whose fetch returns the given bytes; records how it was called. */
function stubSource(bytes: Uint8Array, fileName = ""): UploadedReceiptSource & {
  calls: Array<{ token: string; hint?: string }>;
} {
  const calls: Array<{ token: string; hint?: string }> = [];
  return {
    calls,
    async prepare() {
      return { upload_url: "https://host/receipt-upload/x?exp=1&sig=y", upload_token: TOKEN, expires_at: "", max_bytes: 5 };
    },
    async fetch(token, hint) {
      calls.push({ token, hint });
      return { bytes, fileName };
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createExpenseFromUpload", () => {
  it("consumes the staged bytes by token and creates the expense with them attached", async () => {
    let postBody: { expense: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") {
        return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/v2/expenses") && method === "POST") {
        postBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/1001", dated_on: "2026-07-16", gross_value: "-42.5" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const source = stubSource(PDF_BYTES);
    const res = await createExpenseFromUpload(makeCtx(), baseInput, source);

    expect(res.created).toBe(true);
    if (res.created) {
      expect(res.id).toBe("1001");
      expect(res.attachment_present).toBe(true);
    }
    expect(res.attachment_source).toBe("upload");
    // bytes were sourced for the exact token, never via the model
    expect(source.calls[0]?.token).toBe(TOKEN);
    const att = postBody!.expense.attachment as Record<string, unknown>;
    expect(att.content_type).toBe("application/x-pdf");
    expect(typeof att.data).toBe("string");
    expect(postBody!.expense.currency).toBe("GBP");
  });

  it("passes attachment_filename through to the source as a naming hint", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).includes("/v2/expenses") && method === "GET") {
        return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/1002" } }), {
        status: 201, headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const source = stubSource(PDF_BYTES);
    await createExpenseFromUpload(
      makeCtx(),
      { ...baseInput, attachment_filename: "trainline-2026-07-16.pdf" } as CreateExpenseFromUploadInput,
      source,
    );
    expect(source.calls[0]?.hint).toBe("trainline-2026-07-16.pdf");
  });

  it("does NOT create an expense when the staged bytes aren't a PDF/image (magic-byte sniff)", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).includes("/v2/expenses") && method === "POST") {
        throw new Error("must not POST when the attachment is rejected");
      }
      return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createExpenseFromUpload(makeCtx(), baseInput, stubSource(NOT_A_PDF)),
    ).rejects.toBeInstanceOf(ReceiptFetchError);
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0);
  });

  it("refuses to double-book: dedupe on receipt_reference returns created:false, no POST", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") {
        return new Response(
          JSON.stringify({
            expenses: [
              { url: "https://api.freeagent.com/v2/expenses/778", receipt_reference: "TR-625944892200", dated_on: "2026-07-16", gross_value: "-42.5" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/expenses") && method === "POST") throw new Error("must not POST when duplicate exists");
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpenseFromUpload(makeCtx(), baseInput, stubSource(PDF_BYTES));
    expect(res.created).toBe(false);
    if (!res.created) expect(res.existing_url).toContain("778");
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0);
  });

  it("propagates a source failure (expired/consumed token) without creating an expense", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).includes("/v2/expenses") && method === "POST") throw new Error("must not POST on source failure");
      return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const failing: UploadedReceiptSource = {
      async prepare() {
        return { upload_url: "", upload_token: TOKEN, expires_at: "", max_bytes: 5 };
      },
      async fetch() {
        throw new Error("No staged receipt for that upload_token — it was never uploaded, has expired, or was already consumed.");
      },
    };
    await expect(createExpenseFromUpload(makeCtx(), baseInput, failing)).rejects.toThrow(/already consumed/);
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0);
  });
});

const attachInput: AttachReceiptToExpenseFromUploadInput = {
  expense: "https://api.freeagent.com/v2/expenses/64182243",
  upload_token: TOKEN,
} as AttachReceiptToExpenseFromUploadInput;

describe("attachReceiptToExpenseFromUpload", () => {
  it("PUTs the staged receipt onto an existing expense (by URL)", async () => {
    let putUrl = "";
    let putBody: { expense: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses/64182243") && method === "PUT") {
        putUrl = u;
        putBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/64182243" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await attachReceiptToExpenseFromUpload(makeCtx(), attachInput, stubSource(PDF_BYTES));
    expect(res.updated).toBe(true);
    expect(res.id).toBe("64182243");
    expect(res.attachment_present).toBe(true);
    expect(putUrl).toContain("/v2/expenses/64182243");
    const att = putBody!.expense.attachment as Record<string, unknown>;
    expect(att.content_type).toBe("application/x-pdf");
    expect(typeof att.data).toBe("string");
    // a partial update: ONLY the attachment is sent, nothing else clobbered
    expect(Object.keys(putBody!.expense)).toEqual(["attachment"]);
  });

  it("accepts a bare numeric expense id", async () => {
    let putUrl = "";
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      putUrl = String(url);
      return new Response(JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/64182243" } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await attachReceiptToExpenseFromUpload(
      makeCtx(),
      { ...attachInput, expense: "64182243" } as AttachReceiptToExpenseFromUploadInput,
      stubSource(PDF_BYTES),
    );
    expect(putUrl).toContain("/v2/expenses/64182243");
  });

  it("does NOT PUT when the staged bytes aren't a PDF/image", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") throw new Error("must not PUT when the attachment is rejected");
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      attachReceiptToExpenseFromUpload(makeCtx(), attachInput, stubSource(NOT_A_PDF)),
    ).rejects.toBeInstanceOf(ReceiptFetchError);
    const puts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PUT");
    expect(puts.length).toBe(0);
  });
});
