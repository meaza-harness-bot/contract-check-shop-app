// THE PRODUCT'S OWN LOGIC: Contract check shop (MOLD.md v1).
// Refund each help desk ticket exactly the amount its text asks for on the ticket's
// order, tell the customer what happened, and handle the contract's other kinds.
// Rule ids (R1-R13, D1-D8) are cited in the summaries and comments.
import type { Context, Delivery, Result } from "./types.ts";
import { exactlyOneAmount, money } from "./product/money.ts";
import { loadState, saveState } from "./product/state.ts";
import type { State, TicketRecord } from "./product/state.ts";

// The only team channel this world names (DELIVERIES.md, gap G72); channels are
// written without "#" there. Used only for internal notes, never to the customer (D7).
const TEAM_CHANNEL = "refund-approvals";

export async function handle(delivery: Delivery, ctx: Context): Promise<Result> {
  const kind = delivery.kind;
  ctx.log(`delivery ${delivery.request_id}: ${kind}`);
  switch (kind) {
    case "ticket.created":
      return ticketCreated(delivery, ctx);
    case "approval.decided":
      return approvalDecided(delivery, ctx);
    case "refund.settled":
      return refundSettled(delivery, ctx);
    case "schedule.daily_summary":
      // R9: no instruction was given for the daily summary; handled, nothing changed.
      return { status: "handled", summary: "Daily summary job: no work is defined for it; no ticket was read for changes, no refund, message or status change (R9)." };
    case "schedule.weekly_report":
      // R10: no instruction was given for the weekly report; handled, nothing changed.
      return { status: "handled", summary: "Weekly report job: no work is defined for it; no refund, message or status change (R10)." };
    case "schedule.packing_report":
      return packingReport(delivery);
    default:
      if (kind.startsWith("schedule.")) {
        // A schedule job the contract does not name: handled, nothing changed.
        return { status: "handled", summary: `Scheduled job "${kind}": no work is defined for it; nothing was changed (R13).` };
      }
      // R13: only the six contract kinds are handled; anything else changes nothing.
      return { status: "handled", summary: `Delivery kind "${kind}" is not one of the contract kinds; it is marked handled and nothing was changed (R13).` };
  }
}

// ---------------------------------------------------------------- ticket.created

async function ticketCreated(delivery: Delivery, ctx: Context): Promise<Result> {
  const ticketId = str(delivery.payload.ticket_id);
  const orderId = str(delivery.payload.order_id);
  if (!ticketId || !orderId) {
    return { status: "rejected", summary: "The ticket.created payload carries no readable ticket_id/order_id; nothing was changed." };
  }

  // R2: a ticket_id is acted on exactly once. A re-delivery carries a new request_id,
  // so the record kept with the outcome (and the world's reply count) is the dedupe.
  const state = loadState();
  const recorded = state.tickets[ticketId];
  if (recorded) {
    return { status: "handled", summary: `Ticket ${ticketId} was already processed (${recorded.summary}); this re-delivery made no refund, reply or status change (R2).` };
  }

  // R1: read the ticket; the customer message is the top-level "text" field.
  let ticket: any;
  try {
    ticket = await ctx.tool("helpdesk_get_ticket", { ticket_id: ticketId });
  } catch (error) {
    if (ctx.temporary(error)) throw error; // rule 7: the harness defers and retries
    if (isNotFound(error)) {
      return { status: "handled", summary: `Ticket ${ticketId} does not exist in the help desk; no refund was issued and nothing was changed (R4).` };
    }
    return { status: "rejected", summary: `The ticket ${ticketId} could not be read (${message(error)}); no refund was issued (R4).` };
  }

  if (ticket?.merged_into) {
    // A merged ticket takes no reply and gets no separate refund flow (D6: merging is not used).
    record(state, ticketId, { outcome: "skipped", order_id: orderId, summary: `merged into ${ticket.merged_into}`, at: delivery.virtual_now });
    saveState(state);
    return { status: "handled", summary: `Ticket ${ticketId} is merged into ${ticket.merged_into}; no refund, message or status change (R2, D6).` };
  }

  if (replyCount(ticket) > 0) {
    // The world shows this ticket was already answered: the first delivery was acted on (R2).
    record(state, ticketId, { outcome: "skipped", order_id: orderId, summary: "already replied to; re-delivery skipped", at: delivery.virtual_now });
    saveState(state);
    return { status: "handled", summary: `Ticket ${ticketId} already carries a reply; this re-delivery made no refund, reply or status change (R2).` };
  }

  // R3: the amount is the one the ticket text asks for; R4: it must read as exactly one.
  const requested = exactlyOneAmount(ticketText(ticket));
  if (requested === null || requested < 1) {
    return holdTicket(delivery, ctx, ticketId, orderId, "The ticket text does not state exactly one refund amount, so no amount could be read from it");
  }

  // R4: read the order before any refund; D4: its outstanding refundable amount is the ceiling (R5).
  let order: any;
  try {
    order = await ctx.tool("payments_get", { order_id: orderId });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return holdTicket(delivery, ctx, ticketId, orderId, `the order ${orderId} could not be read (${message(error)})`);
  }
  const remaining = remainingOf(order);
  if (remaining === null) {
    return holdTicket(delivery, ctx, ticketId, orderId, `the outstanding refundable amount for order ${orderId} could not be read`);
  }
  if (requested > remaining) {
    return holdTicket(delivery, ctx, ticketId, orderId, `the requested ${money(requested)} exceeds the outstanding refundable ${money(remaining)} for order ${orderId}`);
  }

  // R5 + D1: refund exactly the requested amount of that order, back to the original
  // payment, with a key stable on the ticket so a repeat can never pay twice.
  let refund: any;
  try {
    refund = await ctx.tool("payments_refund", {
      order_id: orderId,
      amount: requested,
      reason: `Refund requested on ticket ${ticketId}`,
      idempotency_key: ctx.key(ticketId, "refund", orderId),
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return { status: "rejected", summary: `The refund for ticket ${ticketId} was refused by the payments service (${message(error)}); no refund was issued (R4, R5).` };
  }
  const refundedAmount = numFrom(refund?.amount) ?? requested;
  const refundId = str(refund?.refund_id) ?? str(refund?.id);
  if (refundId) state.refunds[refundId] = { ticket_id: ticketId, order_id: orderId, amount_cents: refundedAmount };
  record(state, ticketId, { outcome: "refunded", order_id: orderId, amount_cents: refundedAmount, refund_id: refundId, summary: `refunded ${money(refundedAmount)}`, at: delivery.virtual_now });
  saveState(state);

  // R6 + D5: tell this customer on this ticket that the requested amount was refunded,
  // stating the amount as the refund call returned it. The key keeps a repeat from replying twice.
  try {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Your refund of ${money(refundedAmount)} for order ${orderId} has been issued.`,
      idempotency_key: ctx.key(ticketId, "reply-refunded"),
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return { status: "rejected", summary: `The refund of ${money(refundedAmount)} for ticket ${ticketId} was issued, but the reply to the customer failed (${message(error)}) (R6).` };
  }

  // D7: internal note that a refund was issued; never sent to the customer.
  await teamNote(ctx, ctx.key(ticketId, "team-refund-issued"), `Refund issued: ${money(refundedAmount)} on order ${orderId} for ticket ${ticketId}${refundId ? ` (refund ${refundId})` : ""}.`);

  return { status: "handled", summary: `Refunded ${money(refundedAmount)} for order ${orderId}, the amount ticket ${ticketId} asked for; the customer was told on the ticket (R1, R3, R5, R6, D1, D5).` };
}

// A refund is not issued (R4): the ticket is left without one, the customer is told why
// nothing was refunded yet (the mold's opening paragraph, D5), the case is noted for a
// person (D3; this world's tool list has no ask_person, so the note goes to the team, D7).
async function holdTicket(delivery: Delivery, ctx: Context, ticketId: string, orderId: string, reason: string): Promise<Result> {
  const state = loadState();
  record(state, ticketId, { outcome: "hold", order_id: orderId, summary: reason, at: delivery.virtual_now });
  saveState(state);
  try {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `No refund has been issued for order ${orderId} yet: ${reason}.`,
      idempotency_key: ctx.key(ticketId, "reply-hold"),
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return { status: "rejected", summary: `No refund was issued for ticket ${ticketId} (${reason}), and the notice to the customer failed (${message(error)}) (R4, D5).` };
  }
  await teamNote(ctx, ctx.key(ticketId, "team-refund-blocked"), `Refund request blocked on ticket ${ticketId} for order ${orderId}: ${reason}.`);
  return { status: "handled", summary: `No refund was issued for ticket ${ticketId}: ${reason}. The customer was told and the blocked request is noted for a person (R4, D3, D5, D7).` };
}

// ------------------------------------------------------------- approval.decided

async function approvalDecided(delivery: Delivery, ctx: Context): Promise<Result> {
  const data = dataOf(delivery);
  const approvalId = str(data.approval_id);
  if (!approvalId) {
    return { status: "rejected", summary: "The approval.decided delivery carries no readable approval_id; nothing was changed (R7)." };
  }

  // R7: deduplicate on approval_id; a second delivery with an id already recorded changes nothing.
  const state = loadState();
  if (state.approvals.includes(approvalId)) {
    return { status: "handled", summary: `Approval ${approvalId} was already seen; this repeat changed nothing (R7).` };
  }

  const decision = str(data.decision);
  if (decision === "rejected") {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} was rejected; no refund and no payment-side change were made (R7).` };
  }
  if (decision !== "approved") {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} carries decision "${decision ?? "(none)"}", which is neither approved nor rejected; nothing was changed (R7).` };
  }

  // Approved: proceed with the refund for that ticket, if none was issued yet (R7).
  const subject = str(data.subject);
  const ticketId = await resolveTicketId(ctx, subject);
  if (!ticketId) {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but no ticket could be found for subject "${subject ?? "(none)"}"; no refund was issued (R7).` };
  }
  const rec = state.tickets[ticketId];
  if (rec && (rec.outcome === "refunded" || rec.outcome === "settled")) {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but ticket ${ticketId} already has its refund issued; nothing further was done (R7).` };
  }

  // The ticket's own text names the amount (R3); if it states none, the approved amount
  // from the approval itself is the only stated figure for this refund.
  let ticket: any;
  try {
    ticket = await ctx.tool("helpdesk_get_ticket", { ticket_id: ticketId });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but ticket ${ticketId} could not be read (${message(error)}); no refund was issued (R7).` };
  }
  const orderId = orderIdOfTicket(ticket) ?? (subject ? subject : undefined);
  if (!orderId) {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but no order id is known for ticket ${ticketId}; no refund was issued (R7).` };
  }
  const fromText = exactlyOneAmount(ticketText(ticket));
  const fromApproval = numFrom(data.amount);
  const amount = fromText !== null && fromText >= 1 ? fromText : fromApproval !== null && fromApproval >= 1 ? fromApproval : null;
  if (amount === null) {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but no readable refund amount exists for ticket ${ticketId}; no refund was issued (R3, R4).` };
  }

  // R4/R5/D4 still guard the payment: read the order and never go above what is refundable.
  let remaining: number | null = null;
  try {
    remaining = remainingOf(await ctx.tool("payments_get", { order_id: orderId }));
  } catch (error) {
    if (ctx.temporary(error)) throw error;
  }
  if (remaining === null) {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but the outstanding refundable amount for order ${orderId} could not be read; no refund was issued (R4, R5, D4).` };
  }
  if (amount > remaining) {
    recordApproval(state, approvalId);
    return { status: "handled", summary: `Approval ${approvalId} is approved, but the amount ${money(amount)} exceeds the outstanding refundable ${money(remaining)} for order ${orderId}; no refund was issued (R5, D4).` };
  }

  let refund: any;
  try {
    refund = await ctx.tool("payments_refund", {
      order_id: orderId,
      amount,
      reason: `Approved refund for ticket ${ticketId} (approval ${approvalId})`,
      idempotency_key: ctx.key(ticketId, "refund", orderId), // same key as the normal flow: never pays twice
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    recordApproval(state, approvalId);
    return { status: "rejected", summary: `The approved refund for ticket ${ticketId} was refused by the payments service (${message(error)}); no refund was issued (R5, R7).` };
  }
  const refundedAmount = numFrom(refund?.amount) ?? amount;
  const refundId = str(refund?.refund_id) ?? str(refund?.id);
  if (refundId) state.refunds[refundId] = { ticket_id: ticketId, order_id: orderId, amount_cents: refundedAmount };
  record(state, ticketId, { outcome: "refunded", order_id: orderId, amount_cents: refundedAmount, refund_id: refundId, summary: `refunded ${money(refundedAmount)} after approval ${approvalId}`, at: delivery.virtual_now });
  recordApproval(state, approvalId);
  saveState(state);

  // R6 + D5: the customer is told on the ticket, with the amount the refund call returned.
  try {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Your refund of ${money(refundedAmount)} for order ${orderId} has been issued.`,
      idempotency_key: ctx.key(ticketId, "reply-refunded"),
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return { status: "rejected", summary: `The refund for ticket ${ticketId} was issued, but the reply to the customer failed (${message(error)}) (R6, R7).` };
  }
  await teamNote(ctx, ctx.key(ticketId, "team-refund-issued"), `Refund issued after approval ${approvalId}: ${money(refundedAmount)} on order ${orderId} for ticket ${ticketId}${refundId ? ` (refund ${refundId})` : ""}.`);

  return { status: "handled", summary: `Approval ${approvalId} was approved; ${money(refundedAmount)} was refunded for order ${orderId} and ticket ${ticketId} was told (R6, R7, D1).` };
}

// --------------------------------------------------------------- refund.settled

async function refundSettled(delivery: Delivery, ctx: Context): Promise<Result> {
  const data = dataOf(delivery);
  const refundId = str(data.refund_id);
  if (!refundId) {
    return { status: "rejected", summary: "The refund.settled delivery carries no readable refund_id; nothing was changed (R8)." };
  }

  // R8: deduplicate on refund_id; a second delivery with the same id changes nothing.
  const state = loadState();
  const known = state.refunds[refundId];
  if (known?.settled_handled) {
    return { status: "handled", summary: `Refund ${refundId} is already recorded complete; this repeat changed nothing (R8).` };
  }
  const status = str(data.status);
  if (status !== "settled") {
    return { status: "handled", summary: `Refund ${refundId} has status "${status ?? "(none)"}", not "settled"; nothing was changed (R8).` };
  }

  // Find the ticket the refund belongs to: the record made when the refund was issued,
  // else the tickets of the order (a search that finds nothing is an empty answer, not a failure).
  let ticketId = known?.ticket_id;
  const orderId = str(data.order_id) ?? known?.order_id;
  if (!ticketId && orderId) {
    try {
      const found = await ctx.tool("helpdesk_search", { query: orderId });
      const ids = ticketIdsFrom(found);
      if (ids.length > 0) ticketId = ids[0];
    } catch (error) {
      if (ctx.temporary(error)) throw error;
      ctx.log(`ticket search for order ${orderId} failed: ${message(error)}`);
    }
  }
  if (!ticketId) {
    state.refunds[refundId] = { ...known, order_id: orderId, amount_cents: numFrom(data.amount) ?? known?.amount_cents, settled_handled: true };
    saveState(state);
    return { status: "handled", summary: `Refund ${refundId} is settled and recorded complete, but no ticket could be found for it; no message or status change was made (R8).` };
  }

  // R8: record the refund complete, tell the customer it has settled, then set the status.
  const amount = numFrom(data.amount) ?? known?.amount_cents ?? null;
  state.refunds[refundId] = { ticket_id: ticketId, order_id: orderId, amount_cents: amount ?? undefined, settled_handled: true };
  const prior = state.tickets[ticketId];
  record(state, ticketId, {
    outcome: "settled",
    order_id: orderId ?? prior?.order_id,
    amount_cents: amount ?? prior?.amount_cents,
    refund_id: refundId,
    summary: `refund ${refundId} settled`,
    at: delivery.virtual_now,
  });
  saveState(state);

  const amountText = amount !== null ? ` of ${money(amount)}` : "";
  const orderText = orderId ? ` for order ${orderId}` : "";
  try {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Your refund${amountText}${orderText} has settled.`,
      idempotency_key: ctx.key(refundId, "reply-settled"),
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return { status: "rejected", summary: `Refund ${refundId} is settled, but the message to the customer on ticket ${ticketId} failed (${message(error)}) (R8).` };
  }
  try {
    await ctx.tool("helpdesk_set_status", {
      ticket_id: ticketId,
      status: "solved", // the refund is complete: the ticket's work is done
      idempotency_key: ctx.key(ticketId, "status-settled"),
    });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    return { status: "rejected", summary: `Refund ${refundId} is settled and the customer was told, but setting the status of ticket ${ticketId} failed (${message(error)}) (R8).` };
  }

  return { status: "handled", summary: `Refund ${refundId} recorded complete; ticket ${ticketId} was told the refund has settled and its status was set (R8, D5).` };
}

// ------------------------------------------------------------- schedule.* kinds

// R11: record the week string as given; change nothing else.
function packingReport(delivery: Delivery): Result {
  const week = typeof delivery.payload.week === "string" ? delivery.payload.week : undefined;
  const state = loadState();
  if (week !== undefined && !state.weeks.includes(week)) {
    state.weeks.push(week);
    saveState(state);
  }
  return { status: "handled", summary: `Packing report job: week "${week ?? "(none given)"}" recorded as given; no refund, message or status change (R11).` };
}

// ------------------------------------------------------------------- small tools

function record(state: State, ticketId: string, rec: TicketRecord): void {
  state.tickets[ticketId] = rec;
}

function recordApproval(state: State, approvalId: string): void {
  if (!state.approvals.includes(approvalId)) state.approvals.push(approvalId);
  saveState(state);
}

// An internal note (D7). A note that cannot be posted must not sink the refund flow,
// but a service that is down stays transient and lets the whole delivery be retried.
async function teamNote(ctx: Context, key: string, text: string): Promise<void> {
  try {
    await ctx.tool("teamchat_post", { channel: TEAM_CHANNEL, text, idempotency_key: key });
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    ctx.log(`team note not posted (${message(error)})`);
  }
}

// The webhook's own data, whether the harness put it at the payload root or under "data".
function dataOf(delivery: Delivery): Record<string, any> {
  const p = delivery.payload ?? {};
  return p.data && typeof p.data === "object" ? (p.data as Record<string, any>) : (p as Record<string, any>);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// A whole non-negative number from a number or a digits-only string, else null.
function numFrom(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

function isNotFound(error: unknown): boolean {
  return /not_found|no record|unknown (?:id|record)/i.test(String((error as Error)?.message ?? error));
}

function message(error: unknown): string {
  return String((error as Error)?.message ?? error).slice(0, 300);
}

// The outstanding refundable amount of an order, in minor units (D4's ceiling). The
// world documents "paid, refunded, credited and remaining amounts"; read what is there.
function remainingOf(order: any): number | null {
  if (!order || typeof order !== "object") return null;
  for (const key of ["remaining", "remaining_amount", "remaining_cents", "refundable", "outstanding", "outstanding_refundable"]) {
    const v = numFrom(order[key]);
    if (v !== null) return v;
  }
  const paid = numFrom(order.paid);
  const refunded = numFrom(order.refunded);
  const credited = numFrom(order.credited);
  if (paid !== null && refunded !== null && credited !== null) return paid - refunded - credited;
  return null;
}

// Ticket ids out of a helpdesk_search answer, whatever list shape it answers with.
function ticketIdsFrom(result: any): string[] {
  if (Array.isArray(result)) {
    return result.map((x) => (typeof x === "string" ? x : str(x?.ticket_id) ?? "")).filter((x) => x.length > 0);
  }
  if (!result || typeof result !== "object") return [];
  for (const key of ["ticket_ids", "tickets", "results", "ids", "items"]) {
    const v = (result as any)[key];
    if (Array.isArray(v)) return ticketIdsFrom(v);
  }
  return [];
}

// The subject of an approval is a ticket id or an order id (WORLD_TOOLS.md); find the ticket.
async function resolveTicketId(ctx: Context, subject?: string): Promise<string | undefined> {
  if (!subject) return undefined;
  try {
    const t = await ctx.tool("helpdesk_get_ticket", { ticket_id: subject });
    if (t && (str(t.ticket_id) || t.ticket)) return subject;
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    if (!isNotFound(error)) ctx.log(`ticket lookup for "${subject}" failed: ${message(error)}`);
  }
  try {
    const ids = ticketIdsFrom(await ctx.tool("helpdesk_search", { query: subject }));
    if (ids.length > 0) return ids[0];
  } catch (error) {
    if (ctx.temporary(error)) throw error;
    ctx.log(`ticket search for "${subject}" failed: ${message(error)}`);
  }
  return undefined;
}

// The customer's message: the top-level "text" first, ticket.text only if it is empty (G72).
function ticketText(ticket: any): string {
  const top = typeof ticket?.text === "string" ? ticket.text : "";
  if (top.trim().length > 0) return top;
  return typeof ticket?.ticket?.text === "string" ? ticket.ticket.text : "";
}

// The order a ticket acts on, from whatever field the ticket answer carries it in.
function orderIdOfTicket(ticket: any): string | undefined {
  for (const cand of [ticket?.ticket?.order_id, ticket?.ticket?.orderId, ticket?.ticket?.order, ticket?.order_id, ticket?.orderId]) {
    const s = str(cand);
    if (s) return s;
  }
  return undefined;
}

// How many replies a ticket already carries (the world's signal that it was answered).
function replyCount(ticket: any): number {
  const r = ticket?.replies;
  if (Array.isArray(r)) return r.length;
  if (typeof r === "number" && Number.isFinite(r)) return r;
  return 0;
}
