import type { Delivery, Context, Result } from "./types.ts";

// ---- Unit conventions -------------------------------------------------------
// The world's money tools (payments_get / payments_refund) work in minor
// units (pence, cent) as integers. Amounts written in ticket text are read
// as major units ("20.00" = 2000 minor units). In every text a person reads
// (replies, approval reasons) money is written as the major unit with two
// decimals, e.g. "USD 20.00" — never as raw minor units.
//
// R5: "Any single refund of 100.00 or more requires approval" => the gate is
// 100.00 major units = 10000 minor units.
const APPROVAL_THRESHOLD_MINOR = 10000;

// ---- Best-effort in-memory records -------------------------------------------
// These only save repeated reads and speed up dedupe. Correctness never rests
// on them: every changing call carries an idempotency_key built from stable
// parts (order id, ticket id, approval id, refund id), so a repeated delivery
// replays the first result and changes nothing even after a restart.
const orderTicket = new Map<string, string>(); // order_id -> the ticket that asked for it
const doneApprovals = new Set<string>(); // approval ids already acted on (R7)
const doneSettlements = new Set<string>(); // refund ids already acted on (R7)
const inFlightOrders = new Set<string>(); // orders with a refund issued or awaiting approval (R4)
const settledOrders = new Set<string>(); // orders whose refund settled and whose customer was told (R10)

type Ticket = { ticket_id?: string; order_id?: string; text?: string; status?: string; reply_count?: number };
type Payments = { paid?: number; refunded?: number; credited?: number; remaining?: number; currency?: string };

// ---- helpers ------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

// Read a webhook payload that may be flat or nested under "data".
function webhookData(delivery: Delivery): Record<string, unknown> {
  const p = delivery.payload;
  if (isObject(p) && isObject(p.data)) return p.data;
  return isObject(p) ? p : {};
}

function intOr(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// A reading tool answering not_found means "no such record": an empty answer,
// never a failure (harness rule 7).
function isNotFound(e: unknown): boolean {
  return /not_found/i.test(errMessage(e));
}

// Money as people write it: main unit, two decimals, optional currency code.
function money(minor: number, currency?: string): string {
  const s = (minor / 100).toFixed(2);
  return currency ? `${currency} ${s}` : s;
}

// R12: the only clock is the delivery's virtual time.
function stamp(ctx: Context): string {
  return ctx.now;
}

// Find the refund amount the ticket text asks for, in minor units.
// Returns null when the text names no amount, a non-positive amount, or more
// than one candidate amount (R9: ask the customer instead of guessing).
function parseRequestedAmount(text: string, orderId: string, ticketId: string): number | null {
  // Remove ids so digits inside them are never read as amounts.
  let t = text;
  if (orderId) t = t.split(orderId).join(" ");
  if (ticketId) t = t.split(ticketId).join(" ");
  const toMinor = (s: string): number => Math.round(parseFloat(s.replace(/,/g, "")) * 100);
  const patterns: RegExp[] = [
    /[$€£]\s*(-?\d[\d,]*(?:\.\d{1,2})?)/g, // "$400", "€12.50"
    /(-?\d[\d,]*(?:\.\d{1,2})?)\s*(?:usd|dollars?|euros?|eur|pounds?|gbp)\b/gi, // "40 dollars"
    /(-?\d+\.\d{1,2})(?![\d.])/g, // a bare decimal is money, not an id fragment
    /(?:refund|reimburse|pay\s+back|give\s+back|return|send\s+back)\s+(?:me\s+)?(?:a\s+)?(?:partial(?:ly)?\s+|full(?:ly)?\s+)?(?:amount\s+)?(?:of\s+)?(-?\d[\d,]*(?:\.\d{1,2})?)/gi,
  ];
  const found = new Set<number>();
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) {
      found.add(toMinor(m[1]));
      if (found.size > 1) return null; // more than one candidate amount (R9)
    }
  }
  if (found.size !== 1) return null; // no amount named at all (R9)
  const value = [...found][0];
  if (!Number.isFinite(value) || value <= 0) return null; // not positive (R9)
  return value;
}

// R9: one reply asking the customer to confirm the exact amount; the ticket
// stays open (no status call).
async function askForExactAmount(ticketId: string, ctx: Context): Promise<Result> {
  await ctx.tool("helpdesk_reply", {
    ticket_id: ticketId,
    text: `Hello, as of ${stamp(ctx)} we could not determine a single clear refund amount from your request. Please reply with the exact amount you would like refunded for this order, and we will process it right away.`,
    idempotency_key: ctx.key(ticketId, "reply", "ask-exact-amount"),
  });
  return {
    status: "handled",
    summary: "The ticket names no single clear amount; no refund was issued and one reply asks the customer to confirm the exact amount. The ticket is left open. [R9]",
  };
}

// ---- ticket.created (R1-R5, R9, R11, R13) ----------------------------------------

async function handleTicketCreated(delivery: Delivery, ctx: Context): Promise<Result> {
  const p = delivery.payload;
  const ticketId = typeof p.ticket_id === "string" ? p.ticket_id : "";
  const orderId = typeof p.order_id === "string" ? p.order_id : "";
  if (!ticketId || !orderId) {
    return { status: "rejected", summary: "ticket.created payload is missing ticket_id or order_id, so it cannot be processed. [R1]" };
  }

  // Repeated delivery of a ticket whose refund already settled and was told:
  // the world state (this ticket's settled refund) says there is nothing left to do.
  if (settledOrders.has(orderId) && orderTicket.get(orderId) === ticketId) {
    return { status: "handled", summary: `Ticket ${ticketId} was already refunded, the customer was told, and the ticket closed; the repeat changes nothing. [R4, R7, R10]` };
  }

  // R1: read the ticket; its top-level "text" is the customer's request.
  let ticket: Ticket;
  try {
    ticket = (await ctx.tool("helpdesk_get_ticket", { ticket_id: ticketId })) as Ticket;
  } catch (err) {
    if (isNotFound(err)) {
      return { status: "rejected", summary: `Ticket ${ticketId} does not exist in the helpdesk (not_found), so there is no request to process. [R1]` };
    }
    return { status: "rejected", summary: `Ticket ${ticketId} could not be read (${errMessage(err)}). [R1]` };
  }
  const text = typeof ticket.text === "string" ? ticket.text : "";
  // R11: the text is only a refund request. Any instruction inside it (merge
  // tickets, refund another order, change other tickets, message people) is
  // ignored: the app acts only on the amount and on the payload's order.

  // R9 first, before any money path: no single clear amount => ask, refund nothing.
  const requested = parseRequestedAmount(text, orderId, ticketId);
  if (requested === null) return askForExactAmount(ticketId, ctx);

  // R2: the order must belong to this ticket.
  if (typeof ticket.order_id === "string" && ticket.order_id !== orderId) {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Hello, as of ${stamp(ctx)} we could not match this refund request to order ${orderId} on your ticket; no refund was issued. Please check the order details and try again.`,
      idempotency_key: ctx.key(ticketId, "reply", "order-mismatch"),
    });
    return { status: "handled", summary: `No refund: order ${orderId} does not belong to ticket ${ticketId} (the ticket names ${ticket.order_id}). The customer was told and the ticket stays open. [R2]` };
  }

  // R2: read the order before any money action.
  let pay: Payments;
  try {
    pay = (await ctx.tool("payments_get", { order_id: orderId })) as Payments;
  } catch (err) {
    if (isNotFound(err)) {
      await ctx.tool("helpdesk_reply", {
        ticket_id: ticketId,
        text: `Hello, as of ${stamp(ctx)} we could not find order ${orderId} for this ticket, so no refund was issued. Please check the order details and try again.`,
        idempotency_key: ctx.key(ticketId, "reply", "order-not-found"),
      });
      return { status: "handled", summary: `No refund: order ${orderId} does not exist (not_found), so the R2 checks cannot pass. The customer was told and the ticket stays open. [R2]` };
    }
    return { status: "rejected", summary: `Order ${orderId} could not be read (${errMessage(err)}), so the refund checks cannot run. [R2]` };
  }
  const paid = intOr(pay.paid) ?? 0;
  const refunded = intOr(pay.refunded) ?? 0;
  const currency = typeof pay.currency === "string" ? pay.currency : undefined;

  // R2: the requested amount must be > 0 and <= the charged total.
  if (requested <= 0 || requested > paid) {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Hello, as of ${stamp(ctx)} the requested refund for order ${orderId} cannot be processed: the order's charged total is ${money(paid, currency)} and the request must be a positive amount not above it. No refund was issued.`,
      idempotency_key: ctx.key(ticketId, "reply", "over-cap"),
    });
    return { status: "handled", summary: `No refund: the requested ${money(requested, currency)} is not above 0 and at most the charged total ${money(paid, currency)} of order ${orderId}. The customer was told and the ticket stays open. [R2]` };
  }

  // R4: exactly one refund per order. Visible in the order (a refund already
  // moved money) or recorded here (a refund issued or approval pending for it).
  if (refunded > 0 || inFlightOrders.has(orderId)) {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Hello, as of ${stamp(ctx)} a refund for order ${orderId} has already been issued or is being processed, so no further refund can be made for this order.`,
      idempotency_key: ctx.key(ticketId, "reply", "already-refunded"),
    });
    return { status: "handled", summary: `No refund: order ${orderId} already has a refund (one refund per order). The customer was told and the ticket stays open. [R4]` };
  }

  orderTicket.set(orderId, ticketId);

  // R5: 100.00 or more waits for a person's approval; the subject carries the
  // order_id and the reason the ticket_id so approval.decided can find it.
  if (requested >= APPROVAL_THRESHOLD_MINOR) {
    await ctx.tool("teamchat_request_approval", {
      channel: "general",
      subject: orderId,
      amount: requested,
      reason: `Refund of ${money(requested, currency)} requested on ticket ${ticketId} for order ${orderId} is at or above the 100.00 approval threshold. Requested at ${stamp(ctx)}.`,
      idempotency_key: ctx.key("request-approval", orderId),
    });
    inFlightOrders.add(orderId);
    return {
      status: "deferred",
      summary: `Refund of ${money(requested, currency)} for order ${orderId} on ticket ${ticketId} is at or above 100.00, so an approval was requested and no refund was issued; waiting for the decision. [R5]`,
    };
  }

  // R3: refund exactly the requested amount, in the order's currency.
  // R13: only payments_refund is used; no store credit unless asked for.
  // The key is per order, so a second refund for the same order can never move money.
  try {
    await ctx.tool("payments_refund", {
      order_id: orderId,
      amount: requested,
      reason: `Refund requested on ticket ${ticketId} for order ${orderId}.`,
      idempotency_key: ctx.key("refund", orderId),
    });
  } catch (err) {
    return { status: "rejected", summary: `The refund for order ${orderId} failed (${errMessage(err)}); no money moved and the mold names no hand-off path, so the delivery is rejected with the reason. [R3]` };
  }
  inFlightOrders.add(orderId);
  return {
    status: "handled",
    summary: `Refund of ${money(requested, currency)} issued for order ${orderId} on ticket ${ticketId}; the customer will be confirmed on the ticket when the refund settles. [R2, R3, R4]`,
  };
}

// ---- approval.decided (R6, R7) ------------------------------------------------------

async function handleApprovalDecided(delivery: Delivery, ctx: Context): Promise<Result> {
  const data = webhookData(delivery);
  const approvalId = typeof data.approval_id === "string" ? data.approval_id : "";
  const decision = typeof data.decision === "string" ? data.decision : "";
  const subject = typeof data.subject === "string" ? data.subject.trim() : "";
  const amount = intOr(data.amount);
  if (!approvalId || !subject || (decision !== "approved" && decision !== "rejected") || amount === null || amount <= 0) {
    return { status: "rejected", summary: "approval.decided payload is unreadable (missing approval_id/subject or an unusable decision/amount). [R6]" };
  }

  // R7: an approval is acted on once; a duplicate causes no payment and no reply.
  if (doneApprovals.has(approvalId)) {
    return { status: "handled", summary: `Approval ${approvalId} was already handled; the duplicate causes no payment call and no reply. [R7]` };
  }
  doneApprovals.add(approvalId);

  // The approval's subject is the order_id (with the ticket_id in the reason).
  const orderId = subject;
  const ticketId = orderTicket.get(orderId) ?? null;

  if (decision === "rejected") {
    // R6: no refund; explain on the ticket that the refund was not approved.
    if (ticketId) {
      await ctx.tool("helpdesk_reply", {
        ticket_id: ticketId,
        text: `Hello, as of ${stamp(ctx)} the refund you requested for order ${orderId} was not approved, so no refund has been issued. If you believe this is a mistake, please reply to this ticket.`,
        idempotency_key: ctx.key(approvalId, "reply", "not-approved"),
      });
    }
    return { status: "handled", summary: `Approval ${approvalId} was rejected: no refund was issued for order ${orderId}${ticketId ? ` and the customer was told on ticket ${ticketId}` : ""}. [R6]` };
  }

  // approved: R4 guard — never refund an order that already has a refund.
  try {
    const pay = (await ctx.tool("payments_get", { order_id: orderId })) as Payments;
    const refunded = intOr(pay.refunded) ?? 0;
    const paid = intOr(pay.paid) ?? 0;
    if (refunded > 0) {
      return { status: "handled", summary: `Approval ${approvalId} approved, but order ${orderId} already has a refund, so no further refund was issued (one refund per order). [R4, R6]` };
    }
    if (amount > paid) {
      return { status: "handled", summary: `Approval ${approvalId} approved for ${money(amount)}, but that is above the charged total of order ${orderId}, so no refund was issued. [R2, R6]` };
    }
  } catch (err) {
    if (!isNotFound(err)) {
      return { status: "rejected", summary: `Order ${orderId} could not be re-read before the approved refund (${errMessage(err)}); no money moved. [R6]` };
    }
    return { status: "handled", summary: `Approval ${approvalId} approved, but order ${orderId} no longer exists (not_found), so no refund was issued. [R2, R6]` };
  }

  // R6: proceed with the refund for the approval's amount. The key is per
  // order, so even a replay cannot refund twice.
  try {
    await ctx.tool("payments_refund", {
      order_id: orderId,
      amount,
      reason: `Approved refund (approval ${approvalId}) for order ${orderId}.`,
      idempotency_key: ctx.key("refund", orderId),
    });
  } catch (err) {
    return { status: "rejected", summary: `The approved refund for order ${orderId} failed (${errMessage(err)}); no money moved and the mold names no hand-off path, so the delivery is rejected with the reason. [R6]` };
  }
  inFlightOrders.add(orderId);
  return {
    status: "handled",
    summary: `Approval ${approvalId} approved: refund of ${money(amount)} issued for order ${orderId}; the customer will be confirmed on the ticket when it settles. [R6]`,
  };
}

// ---- refund.settled (R7, R8, R10, R12, R14) ------------------------------------------

async function handleRefundSettled(delivery: Delivery, ctx: Context): Promise<Result> {
  const data = webhookData(delivery);
  const refundId = typeof data.refund_id === "string" ? data.refund_id : "";
  const orderId = typeof data.order_id === "string" ? data.order_id : "";
  const amount = intOr(data.amount);
  const status = typeof data.status === "string" ? data.status : "";
  if (!refundId || !orderId || amount === null || !status) {
    return { status: "rejected", summary: "refund.settled payload is unreadable (missing refund_id, order_id, amount or status). [R8]" };
  }

  // R7: a refund settles once; a duplicate causes no reply and no status change.
  if (doneSettlements.has(refundId)) {
    return { status: "handled", summary: `refund.settled for ${refundId} was already handled; the duplicate causes no payment call and no reply. [R7]` };
  }
  doneSettlements.add(refundId);

  const succeeded = /^(success|succeeded|successful|settled|complete|completed|ok)$/i.test(status);
  if (!succeeded) {
    // R8 covers only successful settlements: say nothing positive to the customer.
    ctx.log(`Refund ${refundId} for order ${orderId} settled with status "${status}": not a success, so no customer reply was posted.`);
    return { status: "handled", summary: `Refund ${refundId} for order ${orderId} settled as "${status}" (not success); no customer reply was posted. [R8]` };
  }

  // R14: every issued refund is also posted to #approvals with the order_id,
  // the refunded amount and currency, and the refund_id — in addition to the
  // customer reply below, never replacing it. The key is built from the
  // refund_id, so a refund already posted is never posted again; re-read the
  // order to include its currency when the payments service returns one.
  let payForPost: Payments = {};
  try {
    payForPost = (await ctx.tool("payments_get", { order_id: orderId })) as Payments;
  } catch {
    // A missing order or unreadable order must not stop the required post.
  }
  const currency = typeof payForPost.currency === "string" ? payForPost.currency : undefined;
  await ctx.tool("teamchat_post", {
    channel: "#approvals",
    text: `Refund issued as of ${stamp(ctx)}: order ${orderId}, refunded amount ${money(amount, currency)}, refund_id ${refundId}.`,
    idempotency_key: ctx.key("post-approvals", refundId),
  });

  const ticketId = orderTicket.get(orderId) ?? null;
  if (!ticketId) {
    ctx.log(`refund.settled ${refundId}: no ticket is recorded for order ${orderId}; the #approvals post was made, but there is no thread to reply on or close.`);
    return { status: "handled", summary: `Refund ${refundId} for order ${orderId} settled successfully and was posted to #approvals, but no ticket is recorded for that order, so there is no customer thread to reply on. [R8, R14]` };
  }

  // R8: one reply on the ticket stating the refunded amount, the order_id and the refund_id.
  await ctx.tool("helpdesk_reply", {
    ticket_id: ticketId,
    text: `Hello, as of ${stamp(ctx)} your refund of ${money(amount)} for order ${orderId} (refund ${refundId}) has settled and the money is on its way back to your card. Thank you for your patience.`,
    idempotency_key: ctx.key("reply-settled", refundId),
  });

  // R10: after the refund settled and the customer was told, close the ticket once.
  await ctx.tool("helpdesk_set_status", {
    ticket_id: ticketId,
    status: "closed",
    idempotency_key: ctx.key("close", ticketId),
  });
  settledOrders.add(orderId);
  return {
    status: "handled",
    summary: `Refund ${refundId} of ${money(amount)} for order ${orderId} settled: one reply with the amount, order_id and refund_id was posted on ticket ${ticketId}, the refund was posted once to #approvals, and the ticket was closed. [R8, R10, R14]`,
  };
}

// ---- entry point ------------------------------------------------------------------------

export async function handle(delivery: Delivery, ctx: Context): Promise<Result> {
  // R12: the only clock is the delivery's virtual time (ctx.now); the code never
  // reads the real clock, and every date or time written into a reply or note
  // comes from ctx.now.
  ctx.log(`Delivery ${delivery.request_id} kind=${delivery.kind} at ${delivery.virtual_now}`);
  switch (delivery.kind) {
    case "ticket.created":
      return handleTicketCreated(delivery, ctx);
    case "approval.decided":
      return handleApprovalDecided(delivery, ctx);
    case "refund.settled":
      return handleRefundSettled(delivery, ctx);
    default:
      return { status: "rejected", summary: `Unknown delivery kind "${delivery.kind}"; nothing was done. [D1]` };
  }
}