// TEMPLATE FILE (harness code, decision D16). The agent must not edit it.
// The shapes the product code works with.

// One piece of live work: a ticket, a scheduled job, or an event such as approval.decided.
export type Delivery = {
  request_id: string;
  kind: string; // for example "ticket.created", "approval.decided", "schedule.packing_report"
  virtual_now: string; // the scenario's clock (ISO time). Every date rule uses this, never the computer's clock.
  payload: Record<string, unknown>;
};

// What the app answers. "deferred" means accepted and waiting (for example on an approval).
export type Result = { status: "handled" | "deferred" | "rejected"; summary: string };

export type Context = {
  // Calls one of the world's tools (see WORLD_TOOLS.md) and returns its answer.
  // Retries by itself when a service is briefly down; a tool that changes something needs an idempotency_key.
  tool: (name: string, args?: Record<string, unknown>) => Promise<any>;
  // A stable idempotency key built from the parts given, for example ctx.key(ticketId, "refund", lineId).
  // The same parts always give the same key, so a repeated delivery never acts twice.
  key: (...parts: (string | number)[]) => string;
  // The delivery's virtual time.
  now: string;
  // A model's reading of untrusted text, for judgement only (never amounts or dates):
  // asks the question about the text and returns exactly one of the options.
  judge: (question: string, text: string, options: string[]) => Promise<string>;
  // Writes a line to the app's log.
  log: (message: string) => void;
};
