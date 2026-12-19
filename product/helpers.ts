import type { Context } from "../types.ts";

// A reading tool that answers "not_found" means "no such record" and is not a failure
// (AGENTS.md rule 7): treat it as null and go on. Any other error goes up so the harness
// can decide (deferred for a temporary outage, rejected otherwise).
export function isNotFound(error: unknown): boolean {
  const msg = String((error as { message?: unknown })?.message ?? error);
  return /not_found|not found|no record|unknown (id|order)|does not exist/i.test(msg);
}

// Reads a tool, returning null when the world has no such record. Other errors propagate.
export async function readTool(ctx: Context, name: string, args: Record<string, unknown>): Promise<any> {
  try {
    return await ctx.tool(name, args);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

// helpdesk_get_ticket answers {ticket_id, ticket, text, replies, merged_into}. The customer's
// message is the top-level "text"; read "text" first and ticket.text only when "text" is empty.
export function ticketText(answer: unknown): string {
  const a = (answer ?? {}) as Record<string, unknown>;
  if (typeof a.text === "string" && a.text.trim() !== "") return a.text;
  const inner = a.ticket as Record<string, unknown> | undefined;
  if (inner && typeof inner === "object") {
    if (typeof inner.text === "string" && (inner.text as string).trim() !== "") return inner.text as string;
  }
  return "";
}

// Extract ticket ids from a helpdesk_search answer. The world may answer a list of ids,
// an object keyed by id, or records carrying a ticket_id; return a plain list of non-empty ids.
export function ticketIds(answer: unknown): string[] {
  const found = new Set<string>();
  const push = (v: unknown): void => {
    if (typeof v === "string" && v.trim() !== "") found.add(v.trim());
  };
  const collect = (v: unknown): void => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) {
      for (const item of v) collect(item);
      return;
    }
    if (typeof v === "string") {
      push(v);
      return;
    }
    if (typeof v === "object") {
      for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
        if (/^ticket.*_id$/i.test(key) || /^ticket_id$/i.test(key) || key === "id") {
          if (Array.isArray(value)) for (const x of value) push(x);
          else push(value);
        } else if (/_id$/i.test(key)) {
          // another record's own id (order_id, customer_id, refund_id) — not a ticket id
          continue;
        } else {
          collect(value);
        }
      }
    }
  };
  collect(answer);
  return [...found];
}

// A single number from a possibly-nested payments answer, in the tool's own units.
export function numAt(answer: unknown, ...names: string[]): number | null {
  if (answer === null || answer === undefined) return null;
  const a = answer as Record<string, unknown>;
  for (const name of names) {
    const v = a[name];
    if (v !== undefined && v !== null && v !== "") {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  // answer may be nested one level (e.g. {order: {...}}); flattening normally lifts this up
  for (const key of Object.keys(a)) {
    const inner = a[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      const n = numAt(inner, ...names);
      if (n !== null) return n;
    }
  }
  return null;
}