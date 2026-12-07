import { describe, it, expect, vi, afterEach } from "vitest";

import { gmailApiSource } from "../worker/src/gmail/gmailApiClient.js";
import type { Env } from "../worker/src/env.js";

/**
 * The Worker's Gmail API attachment source (ADR-073 — replaced the ADR-072
 * Apps Script bridge). The only seam is the global `fetch` (stubbed). The
 * module's other imports are type-only, so this runs fine in the plain-node
 * vitest environment.
 */

const CLIENT_ID = "test-client-id.apps.googleusercontent.com";
const CLIENT_SECRET = "test-client-secret";
const REFRESH_TOKEN = "test-refresh-token";
const ACCESS_TOKEN = "ya29.test-access-token";
const LABEL_ID = "Label_42";
// "%PDF-1.4\n" in base64url (Gmail's attachment encoding)
const PDF_B64URL = "JVBERi0xLjQK";

function makeEnv(overrides?: Partial<Env>): Env {
  return {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    GOOGLE_REFRESH_TOKEN: REFRESH_TOKEN,
    ...overrides,
  } as unknown as Env;
}

interface RouteOverrides {
  token?: () => Response;
  labels?: () => Response;
  message?: () => Response;
  attachment?: () => Response;
  messageBody?: object;
  labelsBody?: object;
  attachmentBody?: object;
}

/** Stub fetch routing the four Google endpoints the client calls in order. */
function stubGoogle(overrides: RouteOverrides = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return overrides.token?.() ?? new Response(JSON.stringify({ access_token: ACCESS_TOKEN }), { status: 200 });
    }
    if (url.includes("/labels")) {
      return (
        overrides.labels?.() ??
        new Response(JSON.stringify(overrides.labelsBody ?? { labels: [{ id: LABEL_ID, name: "Receipts" }] }), {
          status: 200,
        })
      );
    }
    if (url.includes("/attachments/")) {
      return (
        overrides.attachment?.() ??
        new Response(JSON.stringify(overrides.attachmentBody ?? { data: PDF_B64URL }), { status: 200 })
      );
    }
    if (url.includes("/messages/")) {
      return (
        overrides.message?.() ??
        new Response(
          JSON.stringify(
            overrides.messageBody ?? {
              labelIds: ["INBOX", LABEL_ID],
              payload: {
                parts: [
                  { filename: "inv.pdf", mimeType: "application/pdf", body: { attachmentId: "att1", size: 9 } },
                ],
              },
            },
          ),
          { status: 200 },
        )
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("gmailApiSource — registration gate", () => {
  it("returns undefined when GOOGLE_CLIENT_ID is unset", () => {
    expect(gmailApiSource(makeEnv({ GOOGLE_CLIENT_ID: undefined }))).toBeUndefined();
  });
  it("returns undefined when GOOGLE_CLIENT_SECRET is unset", () => {
    expect(gmailApiSource(makeEnv({ GOOGLE_CLIENT_SECRET: undefined }))).toBeUndefined();
  });
  it("returns undefined when GOOGLE_REFRESH_TOKEN is unset", () => {
    expect(gmailApiSource(makeEnv({ GOOGLE_REFRESH_TOKEN: undefined }))).toBeUndefined();
  });
  it("returns a source when all three are set", () => {
    expect(gmailApiSource(makeEnv())).toBeDefined();
  });
});

describe("gmailApiSource — credential handling", () => {
  it("sends the refresh grant in the POST body and the access token only in Authorization headers — never in a URL", async () => {
    const fetchMock = stubGoogle();
    await gmailApiSource(makeEnv())!.fetch("msg1");

    for (const [calledUrl] of fetchMock.mock.calls) {
      const u = String(calledUrl);
      expect(u).not.toContain(REFRESH_TOKEN);
      expect(u).not.toContain(CLIENT_SECRET);
      expect(u).not.toContain(ACCESS_TOKEN);
    }
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0]!;
    expect(String(tokenUrl)).toBe("https://oauth2.googleapis.com/token");
    const body = String((tokenInit as RequestInit).body);
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain(`refresh_token=${REFRESH_TOKEN}`);
    // Subsequent Gmail calls carry the bearer in the header.
    const [, labelsInit] = fetchMock.mock.calls[1]!;
    expect((labelsInit as RequestInit).headers).toMatchObject({ authorization: `Bearer ${ACCESS_TOKEN}` });
  });

  it("throws a helpful error when the token exchange returns no access token", async () => {
    stubGoogle({ token: () => new Response(JSON.stringify({}), { status: 200 }) });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/no access token/i);
  });

  it("surfaces only the HTTP status on a Google error — never the response body", async () => {
    stubGoogle({ token: () => new Response(JSON.stringify({ error: "invalid_grant", secret_echo: "x" }), { status: 400 }) });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/HTTP 400\.$/);
  });
});

describe("gmailApiSource — label authorization (fail-closed)", () => {
  it("refuses a message that does not carry the receipts label", async () => {
    stubGoogle({
      messageBody: {
        labelIds: ["INBOX"], // no receipts label
        payload: { parts: [{ filename: "inv.pdf", mimeType: "application/pdf", body: { attachmentId: "a", size: 9 } }] },
      },
    });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/not labelled "Receipts"/);
  });

  it("refuses when the receipts label does not exist at all", async () => {
    stubGoogle({ labelsBody: { labels: [{ id: "Label_1", name: "Other" }] } });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/does not exist/);
  });

  it("matches the label name case-insensitively", async () => {
    stubGoogle({ labelsBody: { labels: [{ id: LABEL_ID, name: "receipts" }] } });
    const result = await gmailApiSource(makeEnv())!.fetch("m");
    expect(result.bytes[0]).toBe(0x25); // %PDF
  });

  it("honours a custom GMAIL_RECEIPTS_LABEL name", async () => {
    stubGoogle({
      labelsBody: { labels: [{ id: LABEL_ID, name: "Expensable" }] },
      messageBody: {
        labelIds: [LABEL_ID],
        payload: { parts: [{ filename: "inv.pdf", mimeType: "application/pdf", body: { attachmentId: "a", size: 9 } }] },
      },
    });
    const result = await gmailApiSource(makeEnv({ GMAIL_RECEIPTS_LABEL: "Expensable" }))!.fetch("m");
    expect(result.fileName).toBe("inv.pdf");
  });

  it("checks the label BEFORE selecting any attachment (order pins the authorization boundary)", async () => {
    const fetchMock = stubGoogle({ messageBody: { labelIds: [], payload: {} } });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/not labelled/);
    // token + labels + message = 3 calls; the attachment endpoint was never hit
    expect(fetchMock.mock.calls).toHaveLength(3);
  });
});

describe("gmailApiSource — attachment selection", () => {
  const multiPartMessage = {
    labelIds: [LABEL_ID],
    payload: {
      parts: [
        { mimeType: "multipart/alternative", parts: [{ filename: "", mimeType: "text/html", body: {} }] },
        { filename: "data.zip", mimeType: "application/zip", body: { attachmentId: "zip1", size: 10 } },
        { filename: "inv.pdf", mimeType: "application/pdf", body: { attachmentId: "pdf1", size: 9 } },
      ],
    },
  };

  it("skips non-PDF/image attachments when no hint is given", async () => {
    const fetchMock = stubGoogle({ messageBody: multiPartMessage });
    const result = await gmailApiSource(makeEnv())!.fetch("m");
    expect(result.fileName).toBe("inv.pdf");
    const attachmentCall = fetchMock.mock.calls.find(([u]) => String(u).includes("/attachments/"));
    expect(String(attachmentCall![0])).toContain("pdf1"); // not zip1
  });

  it("REFUSES a filename hint that names a non-PDF/image attachment (old bridge's hint branch bypassed this)", async () => {
    stubGoogle({ messageBody: multiPartMessage });
    await expect(gmailApiSource(makeEnv())!.fetch("m", "data.zip")).rejects.toThrow(/not a PDF\/image/);
  });

  it("selects the exact attachment when the hint matches", async () => {
    stubGoogle({ messageBody: multiPartMessage });
    const result = await gmailApiSource(makeEnv())!.fetch("m", "inv.pdf");
    expect(result.fileName).toBe("inv.pdf");
  });

  it("throws when the hinted attachment does not exist", async () => {
    stubGoogle({ messageBody: multiPartMessage });
    await expect(gmailApiSource(makeEnv())!.fetch("m", "nope.pdf")).rejects.toThrow(/Attachment not found/);
  });

  it("finds attachments in nested multipart trees", async () => {
    stubGoogle({
      messageBody: {
        labelIds: [LABEL_ID],
        payload: {
          parts: [
            {
              mimeType: "multipart/mixed",
              parts: [{ filename: "deep.pdf", mimeType: "application/pdf", body: { attachmentId: "d1", size: 9 } }],
            },
          ],
        },
      },
    });
    const result = await gmailApiSource(makeEnv())!.fetch("m");
    expect(result.fileName).toBe("deep.pdf");
  });

  it("accepts an octet-stream part with a .pdf filename (magic-byte sniff in core is the real gate)", async () => {
    stubGoogle({
      messageBody: {
        labelIds: [LABEL_ID],
        payload: {
          parts: [{ filename: "inv.pdf", mimeType: "application/octet-stream", body: { attachmentId: "a", size: 9 } }],
        },
      },
    });
    const result = await gmailApiSource(makeEnv())!.fetch("m");
    expect(result.bytes[0]).toBe(0x25);
  });

  it("rejects an over-5MB attachment from the declared size WITHOUT fetching the bytes", async () => {
    const fetchMock = stubGoogle({
      messageBody: {
        labelIds: [LABEL_ID],
        payload: {
          parts: [
            { filename: "big.pdf", mimeType: "application/pdf", body: { attachmentId: "b", size: 6 * 1024 * 1024 } },
          ],
        },
      },
    });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/over 5MB/);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/attachments/"))).toBe(false);
  });

  it("throws when the message has no PDF/image attachment at all", async () => {
    stubGoogle({ messageBody: { labelIds: [LABEL_ID], payload: { parts: [] } } });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/No PDF\/image attachment/);
  });

  it("serves a small INLINE attachment (body.data, no attachmentId) without calling attachments.get", async () => {
    const fetchMock = stubGoogle({
      messageBody: {
        labelIds: [LABEL_ID],
        payload: {
          parts: [{ filename: "tiny.png", mimeType: "image/png", body: { data: PDF_B64URL, size: 9 } }],
        },
      },
    });
    const result = await gmailApiSource(makeEnv())!.fetch("m");
    expect(result.fileName).toBe("tiny.png");
    expect(result.bytes[0]).toBe(0x25);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/attachments/"))).toBe(false);
  });
});

describe("gmailApiSource — bytes", () => {
  it("decodes base64url (- and _ variants) to the right bytes", async () => {
    // 0xFB 0xEF 0xBE encodes to "----" in base64url ("++++" in standard b64) —
    // proves the URL-safe alphabet is translated before decoding.
    stubGoogle({ attachmentBody: { data: "----" } });
    const result = await gmailApiSource(makeEnv())!.fetch("m");
    expect(Array.from(result.bytes)).toEqual([0xfb, 0xef, 0xbe]);
  });

  it("throws when the attachment response has no data", async () => {
    stubGoogle({ attachmentBody: {} });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/no attachment data/i);
  });

  it("wraps a network error as 'unreachable'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/unreachable/i);
  });

  it("throws on a non-JSON body", async () => {
    stubGoogle({ token: () => new Response("<html>", { status: 200 }) });
    await expect(gmailApiSource(makeEnv())!.fetch("m")).rejects.toThrow(/non-JSON/i);
  });
});
