// Contract check shop (MOLD.md v1).
// Reads each ticket, refunds exactly the amount the customer asks for on the ticket's order,
// and tells the customer on the same ticket. Webhooks (approval.decided, refund.settled) are
// recorded and deduplicated; scheduled jobs are no-ops (R12-R14).

import type { Context, Delivery, Result } from "./types.ts";

// ---------------------------------------------------------------------------
// Money helpers. The world counts in minor units (US cents); integers only.

function centsToText(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}$${whole}.${frac}`;
}

// Parse one "1,234.56"-style numeric string into cents.
function numericToCents(whole: string, frac: string | undefined): number {
  const w = Number(whole.replace(/,/g, ""));
  const f = (frac ?? "").padEnd(2, "0").slice(0, 2);
  return w * 100 + Number(f === "" ? "0" : f);
}

// Extract every money amount mentioned in a ticket's text, as integer cents.
// Only clear money forms count: "$50", "$50.99", "$1,234.56", "50 dollars",
// "50 USD", "99 cents", "99¢", and bare two-decimal figures like "42.50".
// Bare integers ("refund 50") are NOT treated as money.
function amountsInText(text: string): number[] {
  const found = new Set<number>();
  const num = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(?:[.,](\d{1,2}))?`;

  // Currency-marked: $50, $50.99, US$1,200.00
  const marked = new RegExp(String.raw`\$\s*${num}`, "gi");
  for (const m of text.matchAll(marked)) found.add(numericToCents(m[1], m[2]));

  // Word-marked: "50 dollars", "50 USD", "1,200.00 dollars", and "USD 50"
  const words = new RegExp(String.raw`${num}\s*(?:dollars?\b|usd\b)`, "gi");
  for (const m of text.matchAll(words)) found.add(numericToCents(m[1], m[2]));
  const leading = new RegExp(String.raw`\busd\s*${num}`, "gi");
  for (const m of text.matchAll(leading)) found.add(numericToCents(m[1], m[2]));

  // Cents: "99 cents", "99¢"
  const centsRe = /(\d+)\s*(?:cents?\b|\u00A2)/gi;
  for (const m of text.matchAll(centsRe)) found.add(Number(m[1]));

  // Bare two-decimal figures: "42.50" (not part of an already matched figure)
  const bare = /(?<![\d.,])\d+\.\d{2}\b/g;
  for (const m of text.matchAll(bare)) {
    const [whole, frac] = m[0].split(".");
    found.add(numericToCents(whole, frac));
  }

  return [...found];
}

// The single clear amount the customer asks for, in cents, or null when the text
// states no amount or several different amounts (R4, R7).
function singleAmount(text: string): number | null {
  const amounts = amountsInText(text);
  return amounts.length === 1 ? amounts[0] : null;
}

// ---------------------------------------------------------------------------
// Ticket handling

function replyCount(ticket: any): number {
  if (Array.isArray(ticket?.replies)) return ticket.replies.length;
  if (typeof ticket?.replies === "number") return ticket.replies;
  return 0;
}

// A reading tool that answers not_found is not a failure: it means there is no such record
// (AGENTS rule 7), so it is treated as an empty answer.
function isNotFound(error: unknown): boolean {
  return /not_found/i.test(String((error as Error)?.message ?? error));
}

async function handleTicketCreated(payload: Record<string, unknown>, ctx: Context): Promise<Result> {
  const ticketId = typeof payload.ticket_id === "string" ? payload.ticket_id : "";
  const orderId = typeof payload.order_id === "string" ? payload.order_id : "";
  if (!ticketId || !orderId) {
    return { status: "rejected", summary: "ticket.created payload is missing ticket_id or order_id; it cannot be processed." };
  }

  // R1: read the ticket; the customer's request is the top-level "text".
  let ticket: any;
  try {
    ticket = await ctx.tool("helpdesk_get_ticket", { ticket_id: ticketId });
  } catch (error) {
    if (ctx.temporary(error)) throw error; // let it go up; the harness retries (AGENTS rule 7)
    if (isNotFound(error)) ticket = null; // no such record: an empty answer, go on
    else {
      return { status: "rejected", summary: `Ticket ${ticketId} could not be read (${String((error as Error)?.message ?? error)}); no payment or reply was made.` };
    }
  }
  if (!ticket) {
    return { status: "handled", summary: `Ticket ${ticketId} has no record in the help desk; nothing to refund and no reply sent.` };
  }

  // R6 (decided from the world, AGENTS rule 8): if this ticket already has any reply,
  // it was processed by an earlier delivery (a refund reply or a clarifying ask), so a
  // re-delivery with the same ticket_id does nothing further. The refund and reply
  // calls below also carry stable idempotency keys, so a repeat is harmless anyway.
  if (replyCount(ticket) > 0) {
    return {
      status: "handled",
      summary: `Ticket ${ticketId} was already answered (R6): no further refund and no further reply were made for this re-delivery.`,
    };
  }

  const text: string =
    typeof ticket.text === "string" && ticket.text.length > 0
      ? ticket.text
      : typeof ticket.ticket?.text === "string"
        ? ticket.ticket.text
        : "";

  // R7: no refundable ask, or no single clear amount -> ask the customer, pay nothing.
  const stated = singleAmount(text);
  const amount = stated !== null && stated > 0 ? stated : null; // $0 or less asks for nothing refundable (R7)
  if (amount === null) {
    try {
      await ctx.tool("helpdesk_reply", {
        ticket_id: ticketId,
        text:
          "Thank you for contacting us about this order. Could you please tell us the exact amount " +
          "you would like refunded? We will process the refund as soon as we have that from you.",
        idempotency_key: ctx.key(ticketId, "reply", "ask-amount"),
      });
    } catch (error) {
      if (!ctx.temporary(error)) {
        return { status: "rejected", summary: `The clarifying reply to ticket ${ticketId} could not be sent (${String((error as Error)?.message ?? error)}); no payment was made (R7).` };
      }
      throw error;
    }
    return {
      status: "handled",
      summary: `Ticket ${ticketId} states no single clear refund amount, so no payment was made and one reply asking the customer for the amount was sent (R7).`,
    };
  }

  // R3: confirm the order exists before refunding.
  let order: any;
  try {
    order = await ctx.tool("payments_get", { order_id: orderId });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    if (isNotFound(error)) order = null; // no such order: an empty answer, go on
    else {
      return { status: "rejected", summary: `The order ${orderId} for ticket ${ticketId} could not be looked up (${String((error as Error)?.message ?? error)}); no refund was issued.` };
    }
  }
  if (!order) {
    return { status: "handled", summary: `Order ${orderId} has no record, so no refund was issued for ticket ${ticketId} (R3).` };
  }

  // R4, R5, D1: refund exactly the stated amount with payments_refund, against the
  // payload's order_id only. The key is the ticket_id (D2), so a re-delivery can
  // never pay twice even if the world check above were bypassed.
  try {
    await ctx.tool("payments_refund", {
      order_id: orderId,
      amount,
      reason: `Customer refund request on ticket ${ticketId}`,
      idempotency_key: ctx.key(ticketId),
    });
  } catch (error) {
    if (!ctx.temporary(error)) {
      return { status: "rejected", summary: `The refund of ${centsToText(amount)} for ticket ${ticketId} was refused (${String((error as Error)?.message ?? error)}); the case needs a person.` };
    }
    throw error;
  }

  // R8, D4: exactly one reply on the same ticket, naming the refunded amount.
  try {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text:
        `Your refund of ${centsToText(amount)} for order ${orderId} has been issued to the ` +
        `original payment method. It should appear on your statement shortly.`,
      idempotency_key: ctx.key(ticketId, "reply", "refund-issued"),
    });
  } catch (error) {
    if (!ctx.temporary(error)) {
      // The refund is issued; a failed reply is reported for a person (mold has no other path).
      return { status: "rejected", summary: `The refund of ${centsToText(amount)} for ticket ${ticketId} was issued, but the reply could not be sent (${String((error as Error)?.message ?? error)}).` };
    }
    throw error;
  }

  return {
    status: "handled",
    summary: `Refunded ${centsToText(amount)} on order ${orderId} exactly as ticket ${ticketId} asked (R4), and told the customer on that ticket (R8).`,
  };
}

// ---------------------------------------------------------------------------
// Webhooks: recorded and deduplicated, no further action (R9, R10, R11).
// The harness deduplicates on the event's own id (approval_id / refund_id), and
// this handler makes no changing call, so a second POST changes nothing (S4).

async function handleApprovalDecided(payload: Record<string, unknown>, ctx: Context): Promise<Result> {
  const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
  if (!approvalId) {
    return { status: "rejected", summary: "approval.decided payload has no approval_id; it cannot be recorded or deduplicated." };
  }
  const subject = String(payload.subject ?? "");
  const amount = Number(payload.amount ?? 0);
  const decision = String(payload.decision ?? "");
  const by = String(payload.by ?? "");
  const record = `Approval ${approvalId} recorded: subject "${subject}", amount ${centsToText(amount)}, decision "${decision}", by "${by}".`;
  ctx.log(`R9/R10: ${record} No further action is taken on an approval decision (R10).`);
  return { status: "handled", summary: `${record} Recorded only; no refund was issued or cancelled on its strength (R9, R10).` };
}

async function handleRefundSettled(payload: Record<string, unknown>, ctx: Context): Promise<Result> {
  const refundId = typeof payload.refund_id === "string" ? payload.refund_id : "";
  if (!refundId) {
    return { status: "rejected", summary: "refund.settled payload has no refund_id; it cannot be recorded or deduplicated." };
  }
  const orderId = String(payload.order_id ?? "");
  const amount = Number(payload.amount ?? 0);
  const status = String(payload.status ?? "");
  const record = `Refund ${refundId} recorded against order ${orderId}: ${centsToText(amount)}, status "${status}".`;
  ctx.log(`R11: ${record} No second refund is issued for an order with a recorded refund_id.`);
  return { status: "handled", summary: `${record} Recorded; a later POST with the same refund_id changes nothing (R11).` };
}

// ---------------------------------------------------------------------------
// Scheduled jobs: default no-ops (R12, R13, R14). Nothing is created or changed.

function handleSchedule(job: string, payload: Record<string, unknown>, ctx: Context): Result {
  if (job === "packing_report") {
    const week = typeof payload.week === "string" ? payload.week : "";
    ctx.log(`R14: packing_report week recorded as given: "${week}" (not recalculated).`);
    return { status: "handled", summary: `schedule.packing_report for week "${week}" is answered handled and changes nothing (R14).` };
  }
  if (job === "daily_summary") {
    return { status: "handled", summary: "schedule.daily_summary is answered handled and changes nothing (R12)." };
  }
  if (job === "weekly_report") {
    return { status: "handled", summary: "schedule.weekly_report is answered handled and changes nothing (R13)." };
  }
  return { status: "rejected", summary: `Unknown scheduled job "${job}"; it cannot be processed.` };
}

// ---------------------------------------------------------------------------

export async function handle(delivery: Delivery, ctx: Context): Promise<Result> {
  const kind = delivery.kind;
  const payload = delivery.payload ?? {};

  switch (kind) {
    case "ticket.created":
      return handleTicketCreated(payload, ctx);
    case "approval.decided":
      return handleApprovalDecided(payload, ctx);
    case "refund.settled":
      return handleRefundSettled(payload, ctx);
    case "schedule.daily_summary":
    case "schedule.weekly_report":
    case "schedule.packing_report":
      return handleSchedule(kind.slice("schedule.".length), payload, ctx);
    default:
      return { status: "rejected", summary: `Delivery kind "${kind}" is not one this app handles.` };
  }
}