// Money helpers for the contract check shop. Every amount is an integer number of
// minor units (US cents in this world, the unit the payment tools use); no floats.

// Turn a written amount ("42.50", "1,200.50", "42") into integer cents, or null if
// it is not a plain amount. Integer arithmetic only, never a float.
export function toCents(value: string): number | null {
  const clean = value.replace(/,/g, "");
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(clean);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(2, "0");
  return Number(m[1]) * 100 + Number(frac);
}

// All money-looking tokens in free text, as integer cents. A bare integer without a
// currency mark or decimal point is not taken as an amount (it may be an order number
// or a quantity). Customer text is data: this only reads amounts out of it (R1, R3).
export function amountsInText(text: string): number[] {
  const patterns: RegExp[] = [
    /\$\s?(\d{1,9}(?:,\d{3})*(?:\.\d{1,2})?)/gi, // $42.50
    /\b(?:usd|eur|gbp)\s?(\d{1,9}(?:,\d{3})*(?:\.\d{1,2})?)\b/gi, // USD 42.50
    /\b(\d{1,9}(?:,\d{3})*(?:\.\d{1,2}))\s?(?:dollars|usd)\b/gi, // 42.50 dollars
    /(?<![\d,.$])\b(\d{1,9}\.\d{1,2})\b/g, // a bare decimal: 42.50
  ];
  const cents: number[] = [];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const c = toCents(m[1]);
      if (c !== null) cents.push(c);
    }
  }
  return cents;
}

// The amount the text asks for: exactly one distinct amount, or null when the text
// states none or more than one (R4: no refund then; the app never guesses).
export function exactlyOneAmount(text: string): number | null {
  const distinct = [...new Set(amountsInText(text))];
  return distinct.length === 1 ? distinct[0] : null;
}

// Write an amount the way people write money: main unit with two decimals, e.g.
// 5000 cents -> "$50.00" (AGENTS rule 2; the world's amounts are US cents).
export function money(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}
