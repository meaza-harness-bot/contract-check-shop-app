import type { Context, Result } from "../types.ts";
import { findMoney, formatMoney } from "./amount.ts";
import { numAt, readTool, ticketIds, ticketText } from "./helpers.ts";

// Track seen refund_ids so a repeated refund.settled changes nothing (R12).
// Memory is a best-effort gate; the idempotency_key on helpdesk_reply is the safety net.
const seenRefunds = new Set<string>();

// Reject a refund.settled payload the app cannot read (missing its own id or order id).
function unreadable(reason: string): Result {
  return { status: "rejected", summary: `refund.settled payload is unreadable: ${reason}.` };
}

export async function handleRefundSettled(data: Record<string, unknown>, ctx: Context): Promise<Result> {
  const refundId = typeof data.refund_id === "string" ? data.refund_id : "";
  const orderId = typeof data.order_id === "string" ? data.order_id : "";
  const status = typeof data.status === "string" ? data.status : "";
  const amount = typeof data.amount === "number" || typeof data.amount === "string" ? Number(data.amount) : NaN;

  if (refundId === "" || orderId === "") return unreadable("missing refund_id or order_id");

  // R12: a refund_id already seen changes nothing and sends nothing.
  if (seenRefunds.has(refundId)) {
    return { status: "handled", summary: `refund.settled ${refundId} already processed; no change and no message (R12).` };
  }

  if (status !== "settled") {
    // A non-settled refund is not money paid: no customer notice, nothing recorded (R13).
    // Still mark as seen so a repeated non-settled delivery also changes nothing.
    seenRefunds.add(refundId);
    return { status: "handled", summary: `refund.settled status "${status}" is not "settled", so no customer notice and nothing recorded (R13).` };
  }

  // R6: If the order is not recognised by payments, send no message.
  const pay = await readTool(ctx, "payments_get", { order_id: orderId });
  const paidRaw = numAt(pay, "paid", "paid_total", "total_paid");
  if (paidRaw === null) {
    seenRefunds.add(refundId);
    return { status: "handled", summary: "Order is not recognised by payments, so no notice is posted (R6)." };
  }

  // Find the ticket that produced this refund, via the order's tickets.
  const search = await readTool(ctx, "helpdesk_search", { query: orderId });
  const ids = ticketIds(search);
  if (ids.length === 0) {
    seenRefunds.add(refundId);
    return { status: "handled", summary: "No ticket found for this settled refund, so no notice is posted (R11)." };
  }

  // Deterministic order: sort alphabetically.
  const sorted = [...ids].sort();

  // Pick the ticket whose asked amount best matches the settled refund amount.
  let target = sorted[0];
  if (Number.isFinite(amount) && sorted.length >= 1) {
    let bestId = sorted[0];
    let bestDist = Infinity;
    for (const id of sorted) {
      const t = await readTool(ctx, "helpdesk_get_ticket", { ticket_id: id });
      const matches = findMoney(ticketText(t));
      if (matches.length === 0) continue;
      // Use the first (earliest) money amount in the text as the ticket's ask.
      const asked = matches[0].cents;
      const d = Math.abs(asked - amount);
      if (d < bestDist) {
        bestDist = d;
        bestId = id;
      }
    }
    target = bestId;
  }

  // R12: idempotency_key from refundId only; a second delivery sends nothing.
  const replyKey = ctx.key("refund-settled", refundId);
  const fmtAmount = formatMoney(Number.isFinite(amount) ? amount : 0);

  await ctx.tool("helpdesk_reply", {
    ticket_id: target,
    text: `Your refund of ${fmtAmount} has been issued.`,
    idempotency_key: replyKey,
  });

  seenRefunds.add(refundId);
  return {
    status: "handled",
    summary: `Posted one notice on ticket ${target} that refund ${refundId} of ${fmtAmount} has been issued (R11, R12).`,
  };
}