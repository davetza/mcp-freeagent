import { describe, it, expect, vi, afterEach } from "vitest";

import { createExpenseFromGmail, type GmailAttachmentSource } from "../src/core/tools/expenses.js";
import { buildAttachmentFromBytes, ReceiptFetchError } from "../src/core/fetchReceipt.js";
import type { FreeAgentContext } from "../src/core/context.js";
import type { CreateExpenseFromGmailInput } from "../src/core/schemas.js";
import type { StoredTokens } from "../src/core/tokenStore.js";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00]); // %PDF-1.4
const NOT_A_PDF = new TextEncoder().encode("<html>not a pdf</html>");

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

const baseInput: CreateExpenseFromGmailInput = {
  user: "https://api.freeagent.com/v2/users/123456",
  category: "https://api.freeagent.com/v2/categories/269",
  dated_on: "2026-05-25",
  gross_value: "-5.0",
  currency: "USD",
  receipt_reference: "IN-66278026",
  description: "Cloudflare invoice IN-66278026",
  gmail_message_id: "19e5f7bf0ba9261d",
} as CreateExpenseFromGmailInput;

/** A source returning the given bytes; records how it was called. */
function stubSource(bytes: Uint8Array, fileName = "cloudflare-invoice.pdf"): GmailAttachmentSource & {
  calls: Array<{ messageId: string; filenameHint?: string }>;
} {
  const calls: Array<{ messageId: string; filenameHint?: string }> = [];
  return {
    calls,
    async fetch(messageId, filenameHint) {
      calls.push({ messageId, filenameHint });
      return { bytes, fileName };
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createExpenseFromGmail", () => {
  it("attaches the Gmail attachment bytes and creates the expense", async () => {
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
          JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/901", dated_on: "2026-05-25", gross_value: "-5.0" } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const source = stubSource(PDF_BYTES);
    const res = await createExpenseFromGmail(makeCtx(), baseInput, source);

    expect(res.created).toBe(true);
    if (res.created) {
      expect(res.id).toBe("901");
      expect(res.attachment_present).toBe(true);
    }
    expect(res.attachment_source).toBe("gmail");
    // the bytes were sourced for the right message id, never via the model
    expect(source.calls[0]?.messageId).toBe("19e5f7bf0ba9261d");
    // the POST carried an inline attachment with the sniffed (normalised) type
    const att = postBody!.expense.attachment as Record<string, unknown>;
    expect(att.content_type).toBe("application/x-pdf");
    expect(typeof att.data).toBe("string");
    expect(postBody!.expense.currency).toBe("USD");
  });

  it("passes attachment_filename through to the source as a selection hint", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).includes("/v2/expenses") && method === "GET") {
        return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/902" } }), {
        status: 201, headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const source = stubSource(PDF_BYTES);
    await createExpenseFromGmail(
      makeCtx(),
      { ...baseInput, attachment_filename: "cloudflare-invoice-2026-05-25.pdf" } as CreateExpenseFromGmailInput,
      source,
    );
    expect(source.calls[0]?.filenameHint).toBe("cloudflare-invoice-2026-05-25.pdf");
  });

  it("truncates the attachment description to 255 chars", async () => {
    let postBody: { expense: Record<string, unknown> } | null = null;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/v2/expenses") && method === "GET") {
        return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      postBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ expense: { url: "https://api.freeagent.com/v2/expenses/903" } }), {
        status: 201, headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await createExpenseFromGmail(
      makeCtx(),
      { ...baseInput, description: "X".repeat(300) } as CreateExpenseFromGmailInput,
      stubSource(PDF_BYTES),
    );
    const att = postBody!.expense.attachment as Record<string, unknown>;
    expect((att.description as string).length).toBe(255);
  });

  it("does NOT create an expense when the attachment isn't a PDF/image (magic-byte sniff)", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).includes("/v2/expenses") && method === "POST") {
        throw new Error("must not POST when the attachment is rejected");
      }
      return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createExpenseFromGmail(makeCtx(), baseInput, stubSource(NOT_A_PDF)),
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
              { url: "https://api.freeagent.com/v2/expenses/778", receipt_reference: "IN-66278026", dated_on: "2026-05-25", gross_value: "-5.0" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v2/expenses") && method === "POST") throw new Error("must not POST when duplicate exists");
      throw new Error(`unexpected ${method} ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await createExpenseFromGmail(makeCtx(), baseInput, stubSource(PDF_BYTES));
    expect(res.created).toBe(false);
    if (!res.created) expect(res.existing_url).toContain("778");
    expect(res.attachment_source).toBe("gmail");
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0);
  });

  it("propagates a source failure without creating an expense", async () => {
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).includes("/v2/expenses") && method === "POST") throw new Error("must not POST on source failure");
      return new Response(JSON.stringify({ expenses: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const failing: GmailAttachmentSource = {
      async fetch() {
        throw new Error("Gmail attachment bridge: message not found");
      },
    };
    await expect(createExpenseFromGmail(makeCtx(), baseInput, failing)).rejects.toThrow(/message not found/);
    const posts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts.length).toBe(0);
  });
});

describe("buildAttachmentFromBytes", () => {
  it("sniffs a PDF, normalises the content type, and base64-encodes faithfully", () => {
    const att = buildAttachmentFromBytes(PDF_BYTES, { fileName: "x.pdf" });
    expect(att.content_type).toBe("application/x-pdf");
    expect(att.file_name).toBe("x.pdf");
    const decoded = Uint8Array.from(atob(att.data), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(PDF_BYTES);
  });

  it("rejects bytes that aren't a PDF/PNG/JPEG/GIF", () => {
    expect(() => buildAttachmentFromBytes(NOT_A_PDF)).toThrow(/magic-byte/i);
  });

  it("rejects bytes over the cap", () => {
    const big = new Uint8Array(200);
    big.set(PDF_BYTES, 0);
    expect(() => buildAttachmentFromBytes(big, { maxBytes: 100 })).toThrow(/cap/i);
  });

  it("derives a default filename from the sniffed type when none is given", () => {
    const att = buildAttachmentFromBytes(PDF_BYTES);
    expect(att.file_name).toBe("receipt.pdf");
  });

  it("sniffs PNG / JPEG / GIF magic bytes and maps the content type + default name", () => {
    const png = buildAttachmentFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.content_type).toBe("image/png");
    expect(png.file_name).toBe("receipt.png");

    const jpeg = buildAttachmentFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { fileName: "photo.jpg" });
    expect(jpeg.content_type).toBe("image/jpeg");
    expect(jpeg.file_name).toBe("photo.jpg");

    const gif = buildAttachmentFromBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]));
    expect(gif.content_type).toBe("image/gif");
    expect(gif.file_name).toBe("receipt.gif");
  });

  it("treats a whitespace-only fileName as absent and falls back to the sniffed default", () => {
    expect(buildAttachmentFromBytes(PDF_BYTES, { fileName: "   " }).file_name).toBe("receipt.pdf");
  });

  it("truncates an over-long file_name to 255 chars", () => {
    const att = buildAttachmentFromBytes(PDF_BYTES, { fileName: "a".repeat(300) + ".pdf" });
    expect(att.file_name.length).toBe(255);
  });
});
