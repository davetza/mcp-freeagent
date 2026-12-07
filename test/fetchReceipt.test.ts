import { describe, it, expect, vi } from "vitest";

import { fetchReceiptAttachment, ReceiptFetchError } from "../src/core/fetchReceipt.js";

/**
 * SSRF + content guards for the receipt URL fetch (ADR-070). This is the
 * security-critical surface: the Worker holds FreeAgent write creds, so a
 * crafted receipt URL must NOT be fetchable off-allowlist or to private hosts.
 */

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00]); // %PDF-1.4
const STRIPE_PDF = "https://pay.stripe.com/invoice/abc/pdf?s=em";
const STRIPE_S3 = "https://stripe-upload-api.s3.us-west-1.amazonaws.com/file/abc?X-Amz-Signature=zzz";

function pdfResponse(headers: Record<string, string> = {}): Response {
  return new Response(PDF_BYTES, {
    status: 200,
    headers: { "content-type": "application/pdf", ...headers },
  });
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

describe("fetchReceiptAttachment — SSRF allowlist", () => {
  it("rejects an off-allowlist host before making any request", async () => {
    const fetchImpl = vi.fn();
    await expect(
      fetchReceiptAttachment("https://evil.example.com/receipt.pdf", { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(ReceiptFetchError);
    expect(fetchImpl).not.toHaveBeenCalled(); // validated before fetch
  });

  it("rejects a non-https URL", async () => {
    const fetchImpl = vi.fn();
    await expect(
      fetchReceiptAttachment("http://pay.stripe.com/x.pdf", { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/non-https/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a literal-IP host", async () => {
    const fetchImpl = vi.fn();
    await expect(
      fetchReceiptAttachment("https://169.254.169.254/latest/meta-data/", { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/literal-IP/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("follows an allowlisted Stripe→S3 redirect and returns the PDF", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://pay.stripe.com/")) return redirect(STRIPE_S3);
      if (u.startsWith("https://stripe-upload-api.s3.")) {
        return pdfResponse({ "content-disposition": 'attachment; filename="Invoice-X5ISGSGZ-0007.pdf"' });
      }
      throw new Error(`unexpected ${u}`);
    });
    const res = await fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.content_type).toBe("application/x-pdf");
    expect(res.file_name).toBe("Invoice-X5ISGSGZ-0007.pdf");
    expect(res.source_url).toContain("stripe-upload-api.s3");
    expect(res.data.length).toBeGreaterThan(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // pay.stripe.com + S3
  });

  it("allows the Stripe RECEIPT host dashboard.stripe.com → files.stripe.com → PDF", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://dashboard.stripe.com/receipts/")) return redirect("https://files.stripe.com/files/abc");
      if (u.startsWith("https://files.stripe.com/")) return pdfResponse();
      throw new Error(`unexpected ${u}`);
    });
    const res = await fetchReceiptAttachment(
      "https://dashboard.stripe.com/receipts/invoices/x/pdf?s=em",
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(res.content_type).toBe("application/x-pdf");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("still blocks a redirect FROM dashboard.stripe.com to a non-allowlisted host", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).startsWith("https://dashboard.stripe.com/")) return redirect("https://evil.example.com/x");
      throw new Error("should not fetch the evil host");
    });
    await expect(
      fetchReceiptAttachment("https://dashboard.stripe.com/receipts/x/pdf?s=em", { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(ReceiptFetchError);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // the evil hop is rejected before its fetch
  });

  it("BLOCKS a redirect to a non-allowlisted host (re-validates every hop)", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).startsWith("https://pay.stripe.com/")) return redirect("https://evil.example.com/steal");
      throw new Error("should never fetch the evil host");
    });
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(ReceiptFetchError);
    // the evil hop is validated (and rejected) BEFORE its fetch
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails closed on an opaque redirect", async () => {
    const fetchImpl = vi.fn(async () => ({ status: 0, type: "opaqueredirect", ok: false, headers: new Headers() }));
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/opaque/i);
  });

  it("throws after exhausting maxRedirects consecutive redirects", async () => {
    const fetchImpl = vi.fn(async () => redirect(STRIPE_S3)); // always redirects, never resolves
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { maxRedirects: 1, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/exceeded.*redirect/i);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // hop 0 + hop 1, then cap exceeded
  });

  it("blocks a redirect that downgrades scheme https→http (re-validated per hop)", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).startsWith("https://pay.stripe.com/")) return redirect("http://pay.stripe.com/receipt.pdf");
      throw new Error("should not fetch the downgraded http URL");
    });
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/non-https/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // http hop blocked before its fetch
  });

  it("base64-encodes non-ASCII bytes faithfully (JPEG round-trip)", async () => {
    const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const fetchImpl = vi.fn(async () =>
      new Response(JPEG_BYTES, { status: 200, headers: { "content-type": "image/jpeg" } }),
    );
    const res = await fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.content_type).toBe("image/jpeg");
    const decoded = Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(JPEG_BYTES); // byte-for-byte, incl. 0xFF high bytes
  });
});

describe("fetchReceiptAttachment — content guards", () => {
  it("rejects a body that isn't a PDF/image (magic-byte sniff)", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(new TextEncoder().encode("<html>not a pdf</html>"), {
        status: 200,
        headers: { "content-type": "application/pdf" }, // lying header — sniff catches it
      }),
    );
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/magic-byte/i);
  });

  it("rejects when Content-Length exceeds the cap (early)", async () => {
    const fetchImpl = vi.fn(async () => pdfResponse({ "content-length": String(10 * 1024 * 1024) }));
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { maxBytes: 5 * 1024 * 1024, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/cap/i);
  });

  it("rejects when the streamed body exceeds the cap", async () => {
    const big = new Uint8Array(1024);
    big.set(PDF_BYTES, 0);
    const fetchImpl = vi.fn(async () => new Response(big, { status: 200, headers: { "content-type": "application/pdf" } }));
    await expect(
      fetchReceiptAttachment(STRIPE_PDF, { maxBytes: 100, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/cap/i);
  });

  it("derives a filename from the URL when no Content-Disposition", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).startsWith("https://pay.stripe.com/")) return redirect("https://files.stripe.com/receipt-123.pdf");
      return pdfResponse();
    });
    const res = await fetchReceiptAttachment(STRIPE_PDF, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.file_name).toBe("receipt-123.pdf");
  });
});
