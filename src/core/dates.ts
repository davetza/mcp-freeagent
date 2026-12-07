/**
 * UK tax year helpers.
 *
 * The UK personal tax year runs 6 April → 5 April. Many FreeAgent queries
 * (expenses, P&L) are most useful when defaulted to "since the start of the
 * current tax year".
 */

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function formatISODate(d: Date): string {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function ukTaxYearStart(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  // Month is 0-indexed; April = 3. Tax year boundary is the 6th.
  const boundary = new Date(Date.UTC(year, 3, 6));
  const startYear = now.getTime() >= boundary.getTime() ? year : year - 1;
  return `${startYear}-04-06`;
}

export function daysAgo(n: number, now: Date = new Date()): string {
  const d = new Date(now.getTime());
  d.setUTCDate(d.getUTCDate() - n);
  return formatISODate(d);
}

export function todayISO(now: Date = new Date()): string {
  return formatISODate(now);
}
