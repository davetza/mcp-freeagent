import { describe, it, expect } from "vitest";

import { buildExpenseAuditEmail, escapeHtml, type ExpenseAuditData } from "../src/core/auditEmail.js";

const base: ExpenseAuditData = {
  tool: "freeagent_create_expense_from_url",
  url: "https://api.freeagent.com/v2/expenses/63256490",
  id: "63256490",
  dated_on: "2026-05-27",
  gross_value: "-180.0",
  sales_tax_rate: "20.0",
  sales_tax_value: "-30.0",
  category: "https://api.freeagent.com/v2/categories/269",
  description: "Anthropic — Claude Max plan 20x",
  receipt_reference: "2838-5590-7434",
  attachment_present: true,
  attachment_source_url: "https://pay.stripe.com/invoice/abc/pdf?s=em",
  currency: "GBP",
};

describe("buildExpenseAuditEmail", () => {
  it("renders a scannable subject + the money breakdown for a VAT-reclaim booking", () => {
    const { subject, html, text } = buildExpenseAuditEmail(base);
    expect(subject).toBe("[DT5] Expense booked · £180.00 · 2026-05-27");
    // gross/net/vat (signed strings shown as positive amounts)
    expect(html).toContain("£180.00");
    expect(html).toContain("£150.00"); // net = 180 − 30
    expect(html).toContain("£30.00");
    expect(html).toContain("VAT reclaimed at 20%");
    expect(html).toContain("Code 269");
    expect(html).toContain("Expense #63256490");
    expect(text).toContain("VAT reclaimed at 20%");
    expect(text).toContain("2838-5590-7434");
  });

  it("shows the supplier-fetch attachment provenance", () => {
    const { html } = buildExpenseAuditEmail(base);
    expect(html).toContain("fetched from the supplier link and attached");
  });

  it("says 'No VAT reclaimed' and omits VAT rows when no VAT field is set", () => {
    const { html } = buildExpenseAuditEmail({ ...base, sales_tax_rate: null, sales_tax_value: null });
    expect(html).toContain("No VAT reclaimed");
    expect(html).not.toContain("Net"); // net row omitted without a VAT figure
  });

  it("flags a missing attachment", () => {
    const { html, text } = buildExpenseAuditEmail({
      ...base,
      attachment_present: false,
      attachment_source_url: undefined,
    });
    expect(html).toContain("No receipt attached");
    expect(text).toContain("NONE attached");
  });

  it("formats a positive gross (refund) without a minus and as £x.xx", () => {
    const { subject } = buildExpenseAuditEmail({ ...base, gross_value: "30.0", sales_tax_value: null, sales_tax_rate: null });
    expect(subject).toContain("£30.00");
  });

  it("HTML-escapes a malicious receipt-derived description", () => {
    const { html } = buildExpenseAuditEmail({ ...base, description: "<script>alert(1)</script>Evil" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("uses the right currency symbol (USD) and falls back for unknown codes", () => {
    expect(buildExpenseAuditEmail({ ...base, currency: "USD" }).subject).toContain("$180.00");
    expect(buildExpenseAuditEmail({ ...base, currency: "CHF" }).subject).toContain("CHF 180.00");
  });

  it("shows plain 'Receipt attached' when attached without a source URL", () => {
    const { html } = buildExpenseAuditEmail({ ...base, attachment_source_url: undefined });
    expect(html).toContain("✓ Receipt attached");
    expect(html).not.toContain("supplier link");
  });

  it("falls back to 'Expense' when description is empty or undefined", () => {
    expect(buildExpenseAuditEmail({ ...base, description: "" }).html).toContain(">Expense<");
    expect(buildExpenseAuditEmail({ ...base, description: undefined }).html).toContain(">Expense<");
  });

  it("escapeHtml handles the core characters", () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });
});
