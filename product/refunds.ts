import type { Context, Result } from "../types.ts";
import { findMoney, formatMoney } from "./amount.ts";
import { readTool, ticketIds, ticketText } from "./helpers.ts";

// Track seen refund_ids so a repeated refund.settled changes nothing (R12).
// Memory is a best-effort gate; the idempotency_key on each changing call is the real
// safety net (a repeated delivery with the same key answers the first result and changes nothing).
const seenRefunds = new Set<string>();

// The team channel where every paid refund is announced (R21, D7). The channel is written
// without "#", the way the world's team chat takes it.
const APPROVALS_CHANNEL = "refund-approvals";

function unreadable(reason: string): Result {
  return { status: "rejected", summary: `refund.settled payload is unreadable: ${reason}.` };
}

// Find the ticket that produced this refund. A single ticket on the order is unambiguous;
// with several, prefer the one whose asked amount best matches the settled amount.
async function findTicket(orderId: string, amount: number, ctx: Context): Promise<string | null> {
  const search = await readTool(ctx, "helpdesk_search", { query: orderId });
  const ids = [...ticketIds(search)].sort();
  if (ids.length === 0) return null;
  if (ids.length === 1 || !Number.isFinite(amount)) return ids[0];
  let best = ids[0];
  let bestDist = Infinity;
  for (const id of ids) {
    const ticket = await readTool(ctx, "helpdesk_get_ticket", { ticket_id: id });
    const matches = findMoney(ticketText(ticket));
    if (matches.length === 0) continue;
    const d = Math.abs(matches[0].cents - amount);
    if (d < bestDist) {
      bestDist = d;
      best = id;
    }
  }
  return best;
}

export async function handleRefundSettled(data: Record<string, unknown>, ctx: Context): Promise<Result> {
  const refundId = typeof data.refund_id === "string" ? data.refund_id : "";
  const orderId = typeof data.order_id === "string" ? data.order_id : "";
  const status = typeof data.status === "string" ? data.status : "";
  const rawAmount = data.amount;
  const amount = typeof rawAmount === "number" || typeof rawAmount === "string" ? Number(rawAmount) : NaN;

  if (refundId === "") return unreadable("missing refund_id");
  if (orderId === "") return unreadable("missing order_id");

  // R12: a refund_id already seen changes nothing and sends nothing.
  if (seenRefunds.has(refundId)) {
    return { status: "handled", summary: `refund.settled ${refundId} already processed; no change and no message (R12).` };
  }

  // R13: a status other than "settled" is not money paid: no customer notice, nothing recorded.
  if (status !== "settled") {
    seenRefunds.add(refundId);
    return { status: "handled", summary: `refund.settled status "${status}" is not "settled"; no customer notice and nothing recorded (R13).` };
  }

  // R11: post one reply on the ticket that produced this refund.
  // R21: one #approvals post carrying only the ids and amount read from the payload
  //       and payments calls. The approvals post happens even when the ticket is
  //       not found, because the refund was paid and must be announced.
  const ticketId = await findTicket(orderId, amount, ctx);
  const fmtAmount = Number.isFinite(amount) ? formatMoney(amount) : "";
  const amountText = fmtAmount === "" ? "" : ` of ${fmtAmount}`;

  if (ticketId !== null) {
    await ctx.tool("helpdesk_reply", {
      ticket_id: ticketId,
      text: `Your refund${amountText} has been issued.`,
      idempotency_key: ctx.key("refund-settled", refundId),
    });
  }

  // R21: always post to #approvals for a settled refund (idempotent on refund_id, so
  // a post already made by the ticket.created handler is not duplicated).
  const ticketRef = ticketId ?? "unknown";
  await ctx.tool("teamchat_post", {
    channel: APPROVALS_CHANNEL,
    text: `Refund ${refundId} issued: ticket ${ticketRef}, order ${orderId}${fmtAmount === "" ? "" : `, amount ${fmtAmount}`}.`,
    idempotency_key: ctx.key("refund-approvals", refundId),
  });

  seenRefunds.add(refundId);
  return {
    status: "handled",
    summary: `Posted approvals notice that refund ${refundId}${fmtAmount === "" ? "" : ` of ${fmtAmount}`} was issued` + (ticketId !== null ? ` and one reply on ticket ${ticketId}` : ` (no ticket found for order ${orderId}, so no customer reply)` ) + ` (R11, R21).`,
  };
}