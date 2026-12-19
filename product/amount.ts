// Money helpers. Tool amounts are minor units (cents). Customer-facing text writes
// amounts the way people write money: major units with two decimals (AGENTS.md rule 2).

export interface MoneyMatch {
  cents: number;
  index: number;
}

// Currency symbol, then a number (e.g. "$25.50", "£10", "€1,250.00"). Group 1 is the number.
const SYMBOL_RE = /(?:[$£€¥])\s*([0-9][0-9,]*(\.[0-9]{1,2})?)/g;
// Number, then a currency word/code (e.g. "25 dollars", "10 euros", "50 usd"). Group 1 the number.
const WORD_RE = /([0-9][0-9,]*(\.[0-9]{1,2})?)\s*(?:usd|gbp|eur|euros?|dollars?|pounds?|cents?|pence)\b/gi;
// A bare money-like decimal (e.g. "12.50"), the way some order data writes amounts.
const DECIMAL_RE = /\b([0-9][0-9,]*\.[0-9]{1,2})\b/g;

function toCents(raw: string): number | null {
  const stripped = raw.replace(/,/g, ""); // strip thousand separators; "." is the decimal point
  if (!/^[0-9]*\.?[0-9]+$/.test(stripped)) return null;
  const n = Number(stripped);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100); // unit unknown beyond "minor units"; treat text as major units
}

// Every money-like amount in the text, in minor units, in order of appearance (de-duped).
export function findMoney(text: string): MoneyMatch[] {
  const out: MoneyMatch[] = [];
  if (!text) return out;
  const seen = new Set<number>();
  for (const re of [SYMBOL_RE, WORD_RE, DECIMAL_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const cents = toCents(m[1]);
      if (cents === null || cents <= 0) continue;
      if (seen.has(m.index)) continue;
      seen.add(m.index);
      out.push({ cents, index: m.index });
    }
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

// Format minor units as "50.00" (major units, two decimals).
export function formatMoney(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const c = Math.abs(Math.round(cents));
  const major = Math.floor(c / 100);
  const minor = c % 100;
  return `${sign}${major}.${String(minor).padStart(2, "0")}`;
}