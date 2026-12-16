// TEMPLATE FILE (harness code, decision D16). The agent must not edit it.
// The app's front: the harness sends it deliveries and webhooks; the product's own logic is in product.ts.
//
//   GET  /health   -> 200 with the version, when ready
//   POST /deliver  -> { request_id, kind, virtual_now, payload }  answers { status, summary }
//   POST /webhook  -> { webhook_id, type, timestamp, data }        (approval.decided, refund.settled, ...)
//
// The same request_id, or the same event, is acted on once: the first answer is kept in the data folder.

import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { World } from "./world.ts";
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
  };
}

// Runs a delivery once. A repeat waits for (or returns) the first answer.
async function once(id: string, delivery: Delivery): Promise<Result> {
  const known = done.get(id);
  if (known) return known;
  let work = working.get(id);
  if (!work) {
    work = handle(delivery, context(delivery.virtual_now, delivery.request_id));
    working.set(id, work);
  }
  try {
    const result = await work;
    const clean: Result = { status: result.status, summary: String(result.summary ?? "").slice(0, 2000) };
    done.set(id, clean);
    appendFileSync(RESULTS, JSON.stringify({ id, result: clean }) + "\n");
    return clean;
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
      // A duplicate event can come with a new webhook id, so the event's own id is preferred.
      const eventId = data.approval_id ?? data.refund_id ?? data.event_id ?? w.webhook_id;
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
