import { describe, it, expect } from "vitest";
import { ukTaxYearStart, daysAgo, todayISO, formatISODate } from "../src/core/dates.js";

describe("ukTaxYearStart", () => {
  it("returns 6 April of the current tax year when after 6 April", () => {
    expect(ukTaxYearStart(new Date("2026-05-22T12:00:00Z"))).toBe("2026-04-06");
  });

  it("returns previous year's 6 April when before 6 April", () => {
    expect(ukTaxYearStart(new Date("2026-03-15T12:00:00Z"))).toBe("2025-04-06");
  });

  it("boundary: exactly 6 April is the start of the new tax year", () => {
    expect(ukTaxYearStart(new Date("2026-04-06T00:00:00Z"))).toBe("2026-04-06");
  });

  it("boundary: 5 April still belongs to the prior tax year", () => {
    expect(ukTaxYearStart(new Date("2026-04-05T23:59:59Z"))).toBe("2025-04-06");
  });
});

describe("daysAgo", () => {
  it("subtracts days and formats ISO", () => {
    expect(daysAgo(90, new Date("2026-05-22T00:00:00Z"))).toBe("2026-02-21");
  });
  it("handles month boundary", () => {
    expect(daysAgo(1, new Date("2026-03-01T00:00:00Z"))).toBe("2026-02-28");
  });
});

describe("formatISODate / todayISO", () => {
  it("formats with zero-padded month and day", () => {
    expect(formatISODate(new Date("2026-01-05T00:00:00Z"))).toBe("2026-01-05");
  });
  it("todayISO returns YYYY-MM-DD", () => {
    expect(todayISO(new Date("2026-12-31T23:00:00Z"))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
