// TEMPLATE FILE (harness code, decision D16). The agent must not edit it; product code uses it as
// ctx.daysBetween. Day counting is done here, in code, so that a model never counts days by hand,
// and in the client's own time zone (gap G73: Halden Trail counts in US Eastern time, and a ticket
// at 19:30 Eastern is already the next day in UTC).

// The calendar date of a date or an ISO time in a time zone, as days since 1970 (gap G73).
function dayNumber(value: string, timeZone: string): number {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const ymd = dateOnly ? value : new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
  const [y, m, d] = ymd.split("-").map(Number);
  if (![y, m, d].every(Number.isFinite)) throw new Error(`not a date: ${value}`);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}
export function daysBetween(from: string, to: string, timeZone = "UTC"): number {
  return dayNumber(to, timeZone) - dayNumber(from, timeZone);
}
