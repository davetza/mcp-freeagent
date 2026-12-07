import { describe, it, expect } from "vitest";
import { ApiGet, ListBankTransactions, ListExpenses } from "../src/core/schemas.js";

describe("ApiGet schema", () => {
  it("accepts a normal path", () => {
    expect(ApiGet.parse({ path: "/users/me" }).path).toBe("/users/me");
  });

  it("accepts a path with query string", () => {
    expect(ApiGet.parse({ path: "/invoices?view=paid&from_date=2025-04-06" }).path).toContain(
      "/invoices",
    );
  });

  it("rejects a '..' segment (S4 first line of defense)", () => {
    expect(() => ApiGet.parse({ path: "/../accounts" })).toThrow(/\.\.|segments/);
  });

  it("rejects a '..' segment mid-path", () => {
    expect(() => ApiGet.parse({ path: "/v2/../company" })).toThrow(/\.\.|segments/);
  });

  it("rejects a path not starting with /", () => {
    expect(() => ApiGet.parse({ path: "users/me" })).toThrow();
  });

  it("rejects a method or body (escape hatch stays GET-only)", () => {
    expect(() => ApiGet.parse({ path: "/bank_transaction_explanations/1", method: "PUT" })).toThrow();
    expect(() =>
      ApiGet.parse({
        path: "/bank_transaction_explanations/1",
        body: { bank_transaction_explanation: { category: "https://api.freeagent.com/v2/categories/350" } },
      }),
    ).toThrow();
  });

  it("allows .. inside the query string (only path component is checked)", () => {
    // Traversal only matters before the '?'; query values are FreeAgent's concern.
    expect(() => ApiGet.parse({ path: "/search?q=..%2Ffoo" })).not.toThrow();
  });
});

describe("ListBankTransactions schema", () => {
  it("requires bank_account_id", () => {
    expect(() => ListBankTransactions.parse({})).toThrow();
  });

  it("accepts numeric or string bank_account_id", () => {
    expect(ListBankTransactions.parse({ bank_account_id: 123 }).bank_account_id).toBe(123);
    expect(ListBankTransactions.parse({ bank_account_id: "123" }).bank_account_id).toBe("123");
  });

  it("rejects malformed dates", () => {
    expect(() => ListBankTransactions.parse({ bank_account_id: "1", from: "2026/01/01" })).toThrow();
  });

  it("accepts YYYY-MM-DD dates", () => {
    const p = ListBankTransactions.parse({ bank_account_id: "1", from: "2026-01-01", to: "2026-01-31" });
    expect(p.from).toBe("2026-01-01");
  });
});

describe("ListExpenses schema", () => {
  it("rejects max_results above ceiling", () => {
    expect(() => ListExpenses.parse({ max_results: 99999 })).toThrow();
  });
  it("accepts in-range max_results", () => {
    expect(ListExpenses.parse({ max_results: 500 }).max_results).toBe(500);
  });
});
