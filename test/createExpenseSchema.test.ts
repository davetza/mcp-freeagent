import { describe, it, expect } from "vitest";

import { CreateExpense, CreateExpenseFromGmail, CreateExpenseFromUrl } from "../src/core/schemas.js";

/** Schema guards for the write tool (ADR-064 §2). */
describe("CreateExpense schema", () => {
  const valid = {
    user: "https://api.freeagent.com/v2/users/123456",
    category: "https://api.freeagent.com/v2/categories/269",
    dated_on: "2026-05-27",
    gross_value: "-180.0",
  };

  it("accepts a minimal valid purchase", () => {
    const parsed = CreateExpense.parse(valid);
    expect(parsed.gross_value).toBe("-180.0"); // sign preserved, no auto-negation
  });

  it("rejects an unknown key (strict)", () => {
    expect(() => CreateExpense.parse({ ...valid, foo: "bar" })).toThrow();
  });

  it("rejects a non-FreeAgent category URL", () => {
    expect(() => CreateExpense.parse({ ...valid, category: "https://evil.example.com/v2/categories/269" })).toThrow();
  });

  it("rejects a category URL containing '..'", () => {
    expect(() =>
      CreateExpense.parse({ ...valid, category: "https://api.freeagent.com/v2/../categories/269" }),
    ).toThrow();
  });

  it("rejects gross_value that is not a decimal string", () => {
    expect(() => CreateExpense.parse({ ...valid, gross_value: "180 quid" })).toThrow();
  });

  it("rejects more than one VAT field (all three pairings)", () => {
    expect(() => CreateExpense.parse({ ...valid, sales_tax_rate: "20.0", sales_tax_value: "-30.0" })).toThrow();
    expect(() =>
      CreateExpense.parse({ ...valid, sales_tax_rate: "20.0", manual_sales_tax_amount: "-30.0" }),
    ).toThrow();
    expect(() =>
      CreateExpense.parse({ ...valid, sales_tax_value: "-30.0", manual_sales_tax_amount: "-30.0" }),
    ).toThrow();
  });

  it("accepts exactly one VAT field", () => {
    expect(() => CreateExpense.parse({ ...valid, sales_tax_rate: "20.0" })).not.toThrow();
  });

  it("accepts a positive gross_value (refund) without requiring a minus sign", () => {
    const parsed = CreateExpense.parse({ ...valid, gross_value: "30.00" });
    expect(parsed.gross_value).toBe("30.00");
  });

  it("normalises application/pdf to application/x-pdf on attachments", () => {
    const parsed = CreateExpense.parse({
      ...valid,
      attachment: { data: "QUJD", file_name: "receipt.pdf", content_type: "application/pdf" },
    });
    expect(parsed.attachment?.content_type).toBe("application/x-pdf");
  });

  it("accepts the widened image content types (image/jpg, image/x-png)", () => {
    for (const ct of ["image/jpg", "image/x-png", "image/jpeg", "image/png", "image/gif"]) {
      expect(() =>
        CreateExpense.parse({ ...valid, attachment: { data: "QUJD", file_name: `r.${ct}`, content_type: ct } }),
      ).not.toThrow();
    }
  });

  it("rejects a disallowed attachment content_type", () => {
    expect(() =>
      CreateExpense.parse({
        ...valid,
        attachment: { data: "QUJD", file_name: "x.exe", content_type: "application/octet-stream" },
      }),
    ).toThrow();
  });

  it("rejects an attachment whose decoded size exceeds 5MB", () => {
    // 6,999,000 base64 chars ≈ 5.25MB decoded → over the 5MB cap.
    const tooBig = "A".repeat(6_999_000);
    expect(() =>
      CreateExpense.parse({
        ...valid,
        attachment: { data: tooBig, file_name: "big.pdf", content_type: "application/x-pdf" },
      }),
    ).toThrow();
  });

  it("rejects base64 with a data: URI prefix", () => {
    expect(() =>
      CreateExpense.parse({
        ...valid,
        attachment: { data: "data:application/pdf;base64,QUJD", file_name: "r.pdf", content_type: "application/x-pdf" },
      }),
    ).toThrow();
  });
});

describe("CreateExpenseFromUrl schema", () => {
  const valid = {
    user: "https://api.freeagent.com/v2/users/123456",
    category: "https://api.freeagent.com/v2/categories/269",
    dated_on: "2026-05-27",
    gross_value: "-180.0",
    attachment_url: "https://pay.stripe.com/invoice/abc/pdf?s=em",
  };

  it("accepts a valid from-url input", () => {
    expect(() => CreateExpenseFromUrl.parse(valid)).not.toThrow();
  });

  it("rejects a non-https attachment_url", () => {
    expect(() => CreateExpenseFromUrl.parse({ ...valid, attachment_url: "http://pay.stripe.com/x.pdf" })).toThrow();
  });

  it("rejects an inline attachment key (this tool takes a URL, not bytes)", () => {
    expect(() =>
      CreateExpenseFromUrl.parse({
        ...valid,
        attachment: { data: "QUJD", file_name: "r.pdf", content_type: "application/x-pdf" },
      }),
    ).toThrow();
  });

  it("still enforces at-most-one VAT field", () => {
    expect(() => CreateExpenseFromUrl.parse({ ...valid, sales_tax_rate: "20.0", sales_tax_value: "-30.0" })).toThrow();
  });
});

describe("CreateExpenseFromGmail schema", () => {
  const valid = {
    user: "https://api.freeagent.com/v2/users/123456",
    category: "https://api.freeagent.com/v2/categories/269",
    dated_on: "2026-05-27",
    gross_value: "-5.0",
    gmail_message_id: "19e5f7bf0ba9261d",
  };

  it("accepts a minimal valid input", () => {
    expect(() => CreateExpenseFromGmail.parse(valid)).not.toThrow();
  });

  it("accepts an optional attachment_filename selector", () => {
    expect(() => CreateExpenseFromGmail.parse({ ...valid, attachment_filename: "cloudflare-invoice.pdf" })).not.toThrow();
  });

  it("rejects an unknown key (strict) — incl. URL/inline-attachment keys from sibling tools", () => {
    expect(() => CreateExpenseFromGmail.parse({ ...valid, attachment_url: "https://pay.stripe.com/x" })).toThrow();
    expect(() =>
      CreateExpenseFromGmail.parse({
        ...valid,
        attachment: { data: "QUJD", file_name: "r.pdf", content_type: "application/x-pdf" },
      }),
    ).toThrow();
  });

  it("rejects a gmail_message_id with illegal characters", () => {
    expect(() => CreateExpenseFromGmail.parse({ ...valid, gmail_message_id: "bad id!" })).toThrow();
    expect(() => CreateExpenseFromGmail.parse({ ...valid, gmail_message_id: "a/b" })).toThrow();
    expect(() => CreateExpenseFromGmail.parse({ ...valid, gmail_message_id: "a.b" })).toThrow();
  });

  it("rejects an empty gmail_message_id (min length)", () => {
    expect(() => CreateExpenseFromGmail.parse({ ...valid, gmail_message_id: "" })).toThrow();
  });

  it("rejects a gmail_message_id over 128 chars", () => {
    expect(() => CreateExpenseFromGmail.parse({ ...valid, gmail_message_id: "a".repeat(129) })).toThrow();
  });

  it("requires gmail_message_id", () => {
    const { gmail_message_id: _omit, ...withoutId } = valid;
    expect(() => CreateExpenseFromGmail.parse(withoutId)).toThrow();
  });

  it("still enforces at-most-one VAT field", () => {
    expect(() => CreateExpenseFromGmail.parse({ ...valid, sales_tax_rate: "20.0", sales_tax_value: "-1.0" })).toThrow();
  });
});
