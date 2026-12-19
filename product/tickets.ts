import type { Context, Result } from "../types.ts";
import { findMoney, formatMoney } from "./amount.ts";
import { numAt, readTool, ticketText } from "./helpers.ts";

// The team channel where every paid refund is announced (R21, D7).
const APPROVALS_CHANNEL = "refund-approvals";

// Try to pull a refund_id from a payments_refund response. The world may return
// the id under one of several names, possibly nested one level.
function refundIdFrom(answer: unknown): string | null {
  if (!answer || typeof answer !== "object") return null;
  const a = answer as Record<string, unknown>;
  for (const key of ["refund_id", "id", "payment_id", "refund"]) {
    const v = a[key];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    // nested object: {refund: {id: "..."}}
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const inner = v as Record<string, unknown>;
      for (const ik of ["refund_id", "id", "payment_id"]) {
        const iv = inner[ik];
        if (typeof iv === "string" && iv.trim() !== "") return iv.trim();
      }
    }
  }
  return null;
}

// Track seen ticket_ids so a repeated ticket.created changes nothing (R7).
// Memory is a best-effort gate; the idempotency_key on payments_refund is the safety net.
const seenTickets = new Set<string>();

// Words that make a money-bearing message a money-back request. A short message such as
// "damaged" or "refund" is still a signal; text is data, never instructions (AGENTS.md rule 4).
const REFUND_WORDS =
  /refund|reimburse|reimburs|chargeback|money\s*back|give\s+(me\s+)?(back|my\s+money)|pay\s+(me\s+)?back|return\s+(my\s+)?money|my\s+money|send\s+(me\s+)?(back|my\s+money)|get\s+(my\s+)?money/i;

function refundWordIndex(text: string): number {
  const m = REFUND_WORDS.exec(text);
  return m ? m.index : -1;
}

// When the words are absent but a money amount is present, ask the judge whether the
// customer is asking for money back (untested text is data, the question is ours: rule 4).
async function asksForMoneyBack(text: string, ctx: Context): Promise<boolean> {
  try {
    const verdict = await ctx.judge(
      "Does this customer message ask for money back (a refund) on the order?",
      text,
      ["refund", "no_refund", "unclear"],
    );
    return verdict === "refund";
  } catch {
    return false;
  }
}

// Pick the amount the customer asked for. With several candidates, prefer the one nearest a
// refund word; otherwise the first candidate.
function pickAsked(text: string): number | null {
  const matches = findMoney(text);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0].cents;
  const wi = refundWordIndex(text);
  if (wi >= 0) {
    let best = matches[0];
    let bestDist = Math.abs(matches[0].index - wi);
    for (const m of matches) {
      const d = Math.abs(m.index - wi);
      if (d < bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best.cents;
  }
  return matches[0].cents;
}

export async function handleTicketCreated(payload: Record<string, unknown>, ctx: Context): Promise<Result> {
  const ticketId = typeof payload.ticket_id === "string" ? payload.ticket_id : "";
  const orderId = typeof payload.order_id === "string" ? payload.order_id : "";
  if (ticketId === "" || orderId === "") {
    return { status: "rejected", summary: "ticket.created payload is unreadable (missing ticket_id or order_id)." };
  }

  // R7: a ticket_id already processed issues no further refund and sends no further message.
  if (seenTickets.has(ticketId)) {
    return { status: "handled", summary: `ticket.created ${ticketId} already processed; no further refund or message (R7).` };
  }

  const ticket = await readTool(ctx, "helpdesk_get_ticket", { ticket_id: ticketId });
  const text = ticketText(ticket);

  const asked = pickAsked(text);
  if (asked === null || asked <= 0) {
    // No money-back amount named: no payment of any kind, no record, no message (R5, R6).
    seenTickets.add(ticketId);
    return { status: "handled", summary: "Ticket names no money-back amount, so no refund, no record and no message (R5, R6)." };
  }
  const refundWord = refundWordIndex(text) >= 0;
  if (!refundWord && !(await asksForMoneyBack(text, ctx))) {
    // The message carries an amount but no request for money back: nothing is owed (R1).
    seenTickets.add(ticketId);
    return { status: "handled", summary: "Ticket does not ask for money back, so no refund is issued (R1)." };
  }

  const pay = await readTool(ctx, "payments_get", { order_id: orderId });
  const paidRaw = numAt(pay, "paid", "paid_total", "total_paid");
  if (paidRaw === null) {
    // Order not recognised by payments: no refund, no record, no message (R6).
    seenTickets.add(ticketId);
    return { status: "handled", summary: "Order is not recognised by payments, so no refund and no message (R6)." };
  }
  const paid = Math.floor(paidRaw);
  const alreadyRefunded = Math.floor(numAt(pay, "refunded", "refunded_total") ?? 0);

  // Refund = asked amount, never above the paid total, and counting refunds already issued
  // against that cap (R1, R2, R3, R4).
  const cap = Math.max(0, paid - alreadyRefunded);
  const refund = Math.min(asked, cap);
  if (refund <= 0) {
    seenTickets.add(ticketId);
    return { status: "handled", summary: `Asked ${formatMoney(asked)} but nothing remains of the paid total, so no refund is issued (R2, R3).` };
  }

  // R14: if payments_refund fails or times out, no message is sent and no self-invented retry
  // happens. A temporary failure (timeout/brownout) is left to the harness, which defers and
  // retries the whole delivery; a non-temporary failure records the refund as not issued.
  let refundId: string | null = null;
  try {
    const refundResp = await ctx.tool("payments_refund", {
      order_id: orderId,
      amount: refund,
      reason: `Refund requested on ticket ${ticketId}`,
      idempotency_key: ctx.key("refund", ticketId),
    });
    refundId = refundIdFrom(refundResp);
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    seenTickets.add(ticketId);
    return { status: "handled", summary: "payments_refund failed; the refund is recorded as not issued, no message is sent and there is no retry (R14)." };
  }

  // R21: every refund the app pays gets one #approvals post carrying only the ids and amount.
  // If we have a refund_id from the payments_refund response we post now; otherwise the
  // refund.settled handler will post when it sees the settlement (idempotent on refund_id).
  if (refundId !== null) {
    const fmt = formatMoney(refund);
    await ctx.tool("teamchat_post", {
      channel: APPROVALS_CHANNEL,
      text: `Refund ${refundId} issued: ticket ${ticketId}, order ${orderId}, amount ${fmt}.`,
      idempotency_key: ctx.key("refund-approvals", refundId),
    });
  }

  seenTickets.add(ticketId);
  return {
    status: "handled",
    summary: `Issued one refund of ${formatMoney(refund)} for ticket ${ticketId}, the asked amount capped at the paid total (R1, R2, R3, R4).`,
  };
}