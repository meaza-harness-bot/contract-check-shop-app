// TEMPLATE FILE (harness code, decision D16). The agent must not edit it.
// The app's front: the harness sends it deliveries and webhooks; the product's own logic is in product.ts.
//
//   GET  /health   -> 200 with the version, when ready
//   POST /deliver  -> { request_id, kind, virtual_now, payload }  answers { status, summary }
//   POST /webhook  -> { webhook_id, type, timestamp, data }        (approval.decided, refund.settled, ...)
//
// The same request_id, or the same event, is acted on once: the first answer is kept in the data folder.

import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { World, WorldError } from "./world.ts";
import { daysBetween } from "./dates.ts";
import { handle } from "./product.ts";
import type { Context, Delivery, Result } from "./types.ts";

const PORT = Number(process.env.PORT ?? 8080);
const VERSION = process.env.APP_VERSION ?? "dev";
const DATA = process.env.APP_DATA_DIR ?? join(import.meta.dirname, "data");
const JUDGE_URL = process.env.JUDGE_URL; // the harness's judgement service (a model), if any
mkdirSync(DATA, { recursive: true });

const world = new World(process.env.WORLD_MCP_URL ?? "", process.env.APP_TOKEN ?? "");

// Answers already given, by request_id or event key. Kept in a file so a restart remembers them.
const RESULTS = join(DATA, "results.jsonl");
const done = new Map<string, Result>();
if (existsSync(RESULTS)) {
  for (const line of readFileSync(RESULTS, "utf8").split("\n")) if (line) {
    const { id, result } = JSON.parse(line);
    done.set(id, result);
  }
}
const working = new Map<string, Promise<Result>>();

// Every world call the app makes, with its answer cut short, for the harness's practice run
// (it shows the builder what really happened) and for the delivery records.
const CALLS = join(DATA, "calls.jsonl");
async function loggedCall(requestId: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const entry: Record<string, unknown> = { request_id: requestId, tool: name, args };
  try {
    const result = await world.call(name, args);
    entry.ok = true;
    entry.result = JSON.stringify(result ?? null).slice(0, 1500);
    return result;
  } catch (error) {
    entry.ok = false;
    entry.error = (error as Error).message.slice(0, 500);
    throw error;
  } finally {
    appendFileSync(CALLS, JSON.stringify(entry) + "\n");
  }
}

function context(now: string, requestId: string): Context {
  return {
    tool: (name, args) => loggedCall(requestId, name, args),
    key: (...parts) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32),
    now,
    judge: async (question, text, options) => {
      if (!JUDGE_URL) throw new Error("no judgement service (JUDGE_URL) configured");
      const response = await fetch(JUDGE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question, text, options }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!response.ok) throw new Error(`judge answered ${response.status}`);
      const { answer } = (await response.json()) as { answer: string };
      if (!options.includes(answer)) throw new Error(`judge gave "${answer}", not one of the options`);
      return answer;
    },
    log: (message) => console.log(`[${now}] ${message}`),
    temporary,
    daysBetween,
  };
}

// A service briefly down (gap G70): the world client's own retries ran out, or the network failed.
function temporary(error: unknown): boolean {
  if (error instanceof WorldError) return error.transient;
  return error instanceof TypeError || /fetch failed|ECONNRESET|ETIMEDOUT|timeout/i.test(String((error as Error)?.message ?? error));
}

function keep(id: string, result: Result): Result {
  const clean: Result = { status: result.status, summary: String(result.summary ?? "").slice(0, 2000) };
  done.set(id, clean);
  appendFileSync(RESULTS, JSON.stringify({ id, result: clean }) + "\n");
  return clean;
}

// When a service stays down longer than the world client's retries (gap G70: Halden Trail has a
// help-desk outage), the delivery is answered "deferred" instead of being lost, and the whole
// delivery is tried again here every RETRY_EVERY_MS until it works or MAX_RETRIES runs out. That is
// safe because every changing call carries an idempotency_key (AGENTS.md rule 3). A restart of the
// app forgets these retries (a known limit, G70).
const RETRY_EVERY_MS = Number(process.env.APP_RETRY_EVERY_MS ?? 15_000);
const MAX_RETRIES = Number(process.env.APP_MAX_RETRIES ?? 40);
const retrying = new Set<string>();
// Waiting deliveries are written down, so a restart, or the next version after a switch, takes them
// over (G16): pending.jsonl is this version's own list; handover.jsonl is what the harness passes on
// from the version before.
const PENDING = join(DATA, "pending.jsonl");
const HANDOVER = join(DATA, "handover.jsonl");
function takeOver(file: string, remove: boolean): void {
  if (!existsSync(file)) return;
  const raw = readFileSync(file, "utf8");
  if (remove) rmSync(file, { force: true });
  const open = new Map<string, Delivery>();
  for (const line of raw.split("\n")) if (line.trim()) {
    const entry = JSON.parse(line) as { id: string; delivery?: Delivery; finished?: boolean };
    if (entry.finished) open.delete(entry.id);
    else if (entry.delivery) open.set(entry.id, entry.delivery);
  }
  for (const [id, delivery] of open) if (!done.has(id)) retryLater(id, delivery);
}
const WAITING: Result = { status: "deferred", summary: "A service the app needs is unavailable right now; the app will try this again by itself." };
function retryLater(id: string, delivery: Delivery): void {
  if (retrying.has(id)) return;
  retrying.add(id);
  appendFileSync(PENDING, JSON.stringify({ id, delivery }) + "\n");
  void (async () => {
    for (let n = 1; n <= MAX_RETRIES; n++) {
      await new Promise((r) => setTimeout(r, RETRY_EVERY_MS));
      try {
        const result = await handle(delivery, context(delivery.virtual_now, delivery.request_id));
        keep(id, result);
        console.log(`retry ${n} of ${id} worked: ${result.status}`);
        break;
      } catch (error) {
        if (!temporary(error)) {
          console.error(`retry ${n} of ${id} failed and will not be tried again: ${(error as Error).message}`);
          break;
        }
      }
    }
    retrying.delete(id);
    appendFileSync(PENDING, JSON.stringify({ id, finished: true }) + "\n");
  })();
}
takeOver(PENDING, false); // this version restarted: carry on with what it was waiting on
setInterval(() => takeOver(HANDOVER, true), 5_000).unref(); // what an older version left behind

// Runs a delivery once. A repeat waits for (or returns) the first answer.
async function once(id: string, delivery: Delivery): Promise<Result> {
  const known = done.get(id);
  if (known) return known;
  if (retrying.has(id)) return WAITING;
  let work = working.get(id);
  if (!work) {
    work = handle(delivery, context(delivery.virtual_now, delivery.request_id));
    working.set(id, work);
  }
  try {
    return keep(id, await work);
  } catch (error) {
    if (!temporary(error)) throw error;
    console.error(`${id}: a service is down (${(error as Error).message.slice(0, 200)}); answering deferred and trying again later`);
    retryLater(id, delivery);
    return WAITING;
  } finally {
    working.delete(id);
  }
}

async function body(req: import("node:http").IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw || "{}");
}

createServer(async (req, res) => {
  const send = (status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, version: VERSION });
    if (req.method === "POST" && req.url === "/deliver") {
      const d = await body(req);
      const delivery: Delivery = { request_id: String(d.request_id), kind: String(d.kind), virtual_now: String(d.virtual_now), payload: d.payload ?? {} };
      return send(200, await once(`request:${delivery.request_id}`, delivery));
    }
    if (req.method === "POST" && req.url === "/webhook") {
      const w = await body(req);
      const data = (w.data ?? {}) as Record<string, unknown>;
      // A duplicate event can come with a new webhook id, so the event's own id is preferred: the
      // field named after the event ("approval.decided" -> approval_id), then event_id or id, then
      // the first field ending in "_id" (P118: a new client's events have other names).
      const own = `${String(w.type).split(".")[0]}_id`;
      const firstId = Object.keys(data).find((k) => k.endsWith("_id"));
      const eventId = data[own] ?? data.approval_id ?? data.refund_id ?? data.event_id ?? data.id ?? (firstId ? data[firstId] : undefined) ?? w.webhook_id;
      const delivery: Delivery = { request_id: `webhook:${String(w.webhook_id)}`, kind: String(w.type), virtual_now: String(w.timestamp ?? ""), payload: data };
      return send(200, await once(`event:${String(w.type)}:${String(eventId)}`, delivery));
    }
    send(404, { error: "not found" });
  } catch (error) {
    // Not kept as an answer: the harness may try again.
    console.error(error);
    send(500, { error: (error as Error).message.slice(0, 500) });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`product app ${VERSION} listening on ${PORT}`));
