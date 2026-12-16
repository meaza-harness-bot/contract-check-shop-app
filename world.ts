// TEMPLATE FILE (harness code, decision D16). The agent must not edit it.
// Calls the world's tools over MCP (Streamable HTTP) with plain fetch, so the app needs no libraries.
// A call that fails because a service is briefly down is tried again for up to about 25 s.
// That is safe because every call that changes something carries an idempotency_key.

export class WorldError extends Error {
  transient: boolean;
  constructor(message: string, transient: boolean) {
    super(message);
    this.transient = transient;
  }
}

// The world takes channel names without "#": "#refund-approvals" is refused with channel_unknown
// (Factory contract, teamchat), while people write channels with "#". So a leading "#" is removed
// from any channel argument here, in code, whatever the product logic passed (gap G68).
export function withoutChannelHash(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  for (const [key, value] of Object.entries(out)) {
    if (/channel/i.test(key) && typeof value === "string") out[key] = value.replace(/^#+/, "");
  }
  return out;
}

// How long one call keeps trying while a service is down (waits 1, 2, 4, 8, 8 ... s). After that the
// error goes up marked transient, and the app answers the delivery "deferred" and tries it again
// later (server.ts, gap G70). Kept well inside a delivery's deadline (60 s by default).
const RETRY_BUDGET_MS = Number(process.env.APP_RETRY_BUDGET_MS ?? 25_000);

const TRANSIENT = /\b(429|500|502|503|504)\b|unavailable|temporarily|timeout|timed out|overloaded|try again/i;

export class World {
  private url: string;
  private token: string;
  private session: string | undefined;
  private protocol = "2025-06-18";
  private ready: Promise<void> | undefined;
  private nextId = 1;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    args = withoutChannelHash(args);
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        await this.connect();
        const reply = await this.post({ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } });
        if (reply.error) throw new WorldError(`${name}: ${JSON.stringify(reply.error)}`, TRANSIENT.test(JSON.stringify(reply.error)));
        const result = reply.result ?? {};
        const text = (result.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
        if (result.isError) throw new WorldError(`${name}: ${text}`, TRANSIENT.test(text));
        if (result.structuredContent) return result.structuredContent;
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      } catch (error) {
        const transient = error instanceof WorldError ? error.transient : true; // network errors are worth another try
        const wait = Math.min(1000 * 2 ** (attempt - 1), 8000);
        if (!transient || Date.now() - started + wait > RETRY_BUDGET_MS) {
          if (error instanceof WorldError) throw error;
          throw new WorldError(`${name}: ${(error as Error).message}`, true);
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  // The MCP handshake: initialize, keep the session id if the server gives one, then "initialized".
  private connect(): Promise<void> {
    this.ready ??= (async () => {
      const init = await this.post({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: { protocolVersion: this.protocol, capabilities: {}, clientInfo: { name: "product-app", version: "1" } },
      });
      if (init.error) throw new WorldError(`initialize: ${JSON.stringify(init.error)}`, false);
      if (init.result?.protocolVersion) this.protocol = init.result.protocolVersion;
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })().catch((error) => {
      this.ready = undefined; // try the handshake again next time
      throw error;
    });
    return this.ready;
  }

  private async post(message: Record<string, unknown>): Promise<any> {
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${this.token}`,
        "mcp-protocol-version": this.protocol,
        ...(this.session ? { "mcp-session-id": this.session } : {}),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(30_000),
    });
    this.session = response.headers.get("mcp-session-id") ?? this.session;
    if (response.status === 202) return {}; // a notification: no answer
    const text = await response.text();
    if (response.status === 404 && this.session) {
      // The server forgot the session: start a new one on the next try.
      this.session = undefined;
      this.ready = undefined;
      throw new WorldError("session expired", true);
    }
    if (!response.ok) throw new WorldError(`HTTP ${response.status}: ${text.slice(0, 300)}`, TRANSIENT.test(String(response.status)) || response.status >= 500);
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      // Server-sent events: the answer is the data line that carries this request's id.
      let answer: any = {};
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5));
        if ("id" in event) answer = event;
      }
      return answer;
    }
    return JSON.parse(text);
  }
}
