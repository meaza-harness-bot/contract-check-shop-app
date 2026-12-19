// THE PRODUCT'S OWN LOGIC. Written from MOLD.md (see AGENTS.md).
import type { Context, Delivery, Result } from "./types.ts";
import { handleTicketCreated } from "./product/tickets.ts";
import { handleRefundSettled } from "./product/refunds.ts";

// Track seen approval_ids so a repeated approval.decided changes nothing (R9).
const seenApprovals = new Set<string>();

export async function handle(delivery: Delivery, ctx: Context): Promise<Result> {
  switch (delivery.kind) {
    case "ticket.created":
      return handleTicketCreated(delivery.payload as Record<string, unknown>, ctx);
    case "refund.settled":
      return handleRefundSettled(delivery.payload as Record<string, unknown>, ctx);
    case "approval.decided": {
      // No amount, approver or channel was ever named, so no approval is requested or acted on;
      // an approval.decided that arrives is only recorded once per approval_id (R9, R10).
      const payload = delivery.payload as Record<string, unknown>;
      const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
      if (approvalId === "") {
        return { status: "rejected", summary: "approval.decided payload is unreadable (missing approval_id)." };
      }
      if (seenApprovals.has(approvalId)) {
        return { status: "handled", summary: `approval.decided ${approvalId} already seen; no change (R9).` };
      }
      seenApprovals.add(approvalId);
      return {
        status: "handled",
        summary: "No approval threshold was ever named, so no refund is held for approval and this approval changes nothing, recorded once per approval_id (R9, R10).",
      };
    }
    case "schedule.daily_summary":
      return { status: "handled", summary: "Daily summary job answered handled; no report is composed and no message is posted (R18)." };
    case "schedule.weekly_report":
      return { status: "handled", summary: "Weekly report job answered handled; no report is composed and no message is posted (R19)." };
    case "schedule.packing_report":
      return { status: "handled", summary: "Packing report job answered handled; the week field is read but not acted on and no message is posted (R20)." };
    default:
      return { status: "rejected", summary: `Unknown delivery kind: ${delivery.kind}` };
  }
}