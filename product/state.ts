// The app's own durable record (R2: "the app keeps the ticket_id it has already
// processed together with the outcome it produced"; R8: "records the refund complete";
// R11: records the packing-report week). Kept in a file next to this module so it
// survives a restart. Per AGENTS rule 8 this record never decides alone: the world
// (reply counts, tool answers) is re-read and wins on disagreement, and every
// changing call carries an idempotency key so a repeat is harmless.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type TicketRecord = {
  outcome: "refunded" | "hold" | "settled" | "skipped";
  order_id?: string;
  amount_cents?: number;
  refund_id?: string;
  summary: string;
  at: string; // the delivery's virtual_now (R12: never wall-clock time)
};

export type RefundRecord = {
  ticket_id?: string;
  order_id?: string;
  amount_cents?: number;
  settled_handled?: boolean;
};

export type State = {
  tickets: Record<string, TicketRecord>;
  refunds: Record<string, RefundRecord>;
  approvals: string[]; // approval_ids already seen (R7)
  weeks: string[]; // packing-report week strings recorded as given (R11)
};

const FILE = join(dirname(fileURLToPath(import.meta.url)), "state.json");

export function loadState(): State {
  try {
    const s = JSON.parse(readFileSync(FILE, "utf8"));
    return {
      tickets: s.tickets && typeof s.tickets === "object" ? s.tickets : {},
      refunds: s.refunds && typeof s.refunds === "object" ? s.refunds : {},
      approvals: Array.isArray(s.approvals) ? s.approvals : [],
      weeks: Array.isArray(s.weeks) ? s.weeks : [],
    };
  } catch {
    return { tickets: {}, refunds: {}, approvals: [], weeks: [] };
  }
}

export function saveState(state: State): void {
  try {
    writeFileSync(FILE, JSON.stringify(state, null, 2));
  } catch {
    // A record that cannot be written must not stop the flow: the idempotency keys
    // and the world checks still keep a repeat harmless.
  }
}
