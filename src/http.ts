/**
 * The hosted MCP endpoint: Streamable HTTP, stateless. Every request carries an
 * OAuth access token that is introspected there and then, and gets its own
 * server and transport, so nothing about a connection outlives the response
 * except its grant's call budget. The token goes into the introspection body
 * and nowhere else.
 */
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isObj } from "./api.js";
import { GrantBackend, readCapped } from "./grant.js";
import { ALLOWED_TOOLS, createServer } from "./server.js";
import { Throttle } from "./throttle.js";

const INTROSPECT_TIMEOUT_MS = 5_000;
const INTROSPECT_MAX_BYTES = 64 * 1024;
/** A JSON-RPC call to one of the five tools is a few hundred bytes. */
export const BODY_MAX_BYTES = 64 * 1024;
/** Time to send the whole body once the token checked out. A slow body holds no slot, but it must not linger either. */
export const BODY_TIMEOUT_MS = 5_000;
const SECRET_MIN_CHARS = 32;
/**
 * Requests doing backend work at once. Each may hold up to RESPONSE_MAX_BYTES
 * of backend data plus its parsed form, and the server runs under a tight
 * memory limit; past this a client gets 503 and retries. A slot is taken only
 * once the body is in, so a client sending slowly holds none.
 */
export const MAX_IN_FLIGHT = 4;
/** Of those, at most this many for one grant, so one connection cannot take them all. */
export const MAX_IN_FLIGHT_PER_GRANT = 2;
/**
 * Bodies being read at once, and per grant. Each may buffer BODY_MAX_BYTES for
 * up to BODY_TIMEOUT_MS before it holds a slot, so this bounds that memory
 * (64 x 64 KiB = 4 MiB) no matter how many sockets a client opens.
 */
export const MAX_BODY_READS = 64;
export const MAX_BODY_READS_PER_GRANT = 4;
/**
 * Introspections in flight. Any bearer string costs one lookup in the api, so
 * a flood of junk tokens is turned away here instead of reaching it.
 */
export const MAX_INTROSPECTIONS = 16;
/** Longer than the throttle window, so a dropped budget was already empty. */
const THROTTLE_IDLE_MS = 120_000;

/** A counting limit, overall and per key. take() answers a release function, or null when full. */
class Gate {
  private count = 0;
  private readonly byKey = new Map<string, number>();

  constructor(
    private readonly max: number,
    private readonly perKey: number = max,
  ) {}

  take(key = ""): (() => void) | null {
    const mine = this.byKey.get(key) ?? 0;
    if (this.count >= this.max || mine >= this.perKey) return null;
    this.count++;
    this.byKey.set(key, mine + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.count--;
      const left = (this.byKey.get(key) ?? 1) - 1;
      if (left > 0) this.byKey.set(key, left);
      else this.byKey.delete(key);
    };
  }
}

export interface HttpConfig {
  /** Public origin, without a trailing slash. */
  publicUrl: string;
  apiInternalUrl: string;
  serviceSecret: string;
  port: number;
}

export interface HttpDeps {
  /** Receives one JSON line per request, without the newline. */
  log?: (line: string) => void;
  now?: () => number;
  /** Defaults to BODY_TIMEOUT_MS; tests shorten it. */
  bodyTimeoutMs?: number;
}

function baseUrl(env: NodeJS.ProcessEnv, name: string, protocols: readonly string[]): string {
  const raw = (env[name] ?? "").trim();
  if (!raw) throw new Error(`${name} is not set.`);
  const wanted = protocols.map((p) => p.slice(0, -1)).join(" or ");
  const bad = new Error(`${name} must be an ${wanted} URL without credentials, query or fragment.`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw bad;
  }
  if (!protocols.includes(u.protocol) || u.username || u.password || u.search || u.hash) throw bad;
  return u.href.replace(/\/+$/, "");
}

/** Throws an Error whose message names the variable and never its value. */
export function readHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const publicUrl = baseUrl(env, "MCP_PUBLIC_URL", ["https:"]);
  const apiInternalUrl = baseUrl(env, "API_INTERNAL_URL", ["http:", "https:"]);
  const serviceSecret = (env.MCP_SERVICE_SECRET ?? "").trim();
  if (!serviceSecret) throw new Error("MCP_SERVICE_SECRET is not set.");
  // Anything else cannot travel in a header.
  if (serviceSecret.length < SECRET_MIN_CHARS || !/^[\x20-\x7e]+$/.test(serviceSecret)) {
    throw new Error(`MCP_SERVICE_SECRET must be at least ${SECRET_MIN_CHARS} printable ASCII characters.`);
  }
  const rawPort = (env.PORT ?? "").trim() || "8080";
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) throw new Error("PORT must be a number from 1 to 65535.");
  return { publicUrl, apiInternalUrl, serviceSecret, port };
}

interface Grant {
  tokenId: string;
  grantId: string;
}

/** The grant behind an access token, or null when it is not active. Throws when the answer cannot be had. */
async function introspect(cfg: HttpConfig, token: string): Promise<Grant | null> {
  const res = await fetch(`${cfg.apiInternalUrl}/internal/oauth/introspect`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-service-secret": cfg.serviceSecret },
    body: JSON.stringify({ token }),
    redirect: "error",
    signal: AbortSignal.timeout(INTROSPECT_TIMEOUT_MS),
  });
  const text = await readCapped(res, INTROSPECT_MAX_BYTES);
  if (res.status !== 200 || text === null) throw new Error("introspection failed");
  const body: unknown = JSON.parse(text);
  if (isObj(body) && body.active === false) return null;
  if (isObj(body) && body.active === true && typeof body.token_id === "string" && typeof body.grant_id === "string") {
    return { tokenId: body.token_id, grantId: body.grant_id };
  }
  throw new Error("introspection failed");
}

const METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
]);

/**
 * The `tool` field of the log line. Only names from fixed lists come out, as
 * the client chooses both method and tool name. A batch is named after its
 * first tool call.
 */
function logName(body: unknown): string | null {
  const messages = (Array.isArray(body) ? body : [body]).filter(isObj);
  const m = messages.find((x) => x.method === "tools/call") ?? messages[0];
  if (!m || typeof m.method !== "string") return null;
  if (m.method !== "tools/call") return METHODS.has(m.method) ? m.method : "other";
  const name = isObj(m.params) ? m.params.name : undefined;
  return (ALLOWED_TOOLS as readonly unknown[]).includes(name) ? (name as string) : "other";
}

/**
 * The request body, "too-large" when it is over the limit (the rest is then
 * discarded), or "too-slow" when it is not all in within BODY_TIMEOUT_MS.
 */
async function readBody(req: IncomingMessage, timeoutMs: number): Promise<string | "too-large" | "too-slow"> {
  const chunks: Buffer[] = [];
  let total = 0;
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    req.destroy();
  }, timeoutMs);
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      total += (chunk as Buffer).length;
      if (total > BODY_MAX_BYTES) {
        req.resume();
        return "too-large";
      }
      chunks.push(chunk as Buffer);
    }
  } catch (err) {
    if (late) return "too-slow";
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return late ? "too-slow" : Buffer.concat(chunks).toString("utf8");
}

function reply(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}, code = -32000): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

interface Entry {
  token_id: string | null;
  tool: string | null;
  toolError: boolean;
}

export function createHttpApp(cfg: HttpConfig, deps: HttpDeps = {}): RequestListener {
  const log = deps.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = deps.now ?? Date.now;
  const grants = new Map<string, { throttle: Throttle; seen: number }>();
  const slots = new Gate(MAX_IN_FLIGHT, MAX_IN_FLIGHT_PER_GRANT);
  const bodyReads = new Gate(MAX_BODY_READS, MAX_BODY_READS_PER_GRANT);
  const introspections = new Gate(MAX_INTROSPECTIONS);
  /** Busy: the client retries. Sent before the body is read, so the connection closes rather than draining it. */
  const busy = (res: ServerResponse) => reply(res, 503, "Busy. Try again in a moment.", { "retry-after": "1", connection: "close" });

  const challenge = `resource_metadata="${cfg.publicUrl}/.well-known/oauth-protected-resource/mcp"`;

  function throttleFor(grantId: string): Throttle {
    const t = now();
    for (const [id, g] of grants) if (t - g.seen > THROTTLE_IDLE_MS) grants.delete(id);
    const g = grants.get(grantId) ?? { throttle: new Throttle(undefined, now), seen: t };
    g.seen = t;
    grants.set(grantId, g);
    return g.throttle;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, entry: Entry): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (path === "/mcp" && (req.method === "GET" || req.method === "DELETE")) {
      return reply(res, 405, "Method not allowed.", { allow: "POST" });
    }
    if (path !== "/mcp" || req.method !== "POST") return reply(res, 404, "Not found.");

    const token = /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return reply(res, 401, "Authorization required.", { "www-authenticate": `Bearer ${challenge}` });
    const length = Number(req.headers["content-length"] ?? 0);
    if (length > BODY_MAX_BYTES) return reply(res, 413, "Request body too large.", { connection: "close" });
    const introspected = introspections.take();
    if (!introspected) return busy(res);
    let grant: Grant | null;
    try {
      grant = await introspect(cfg, token);
    } catch {
      return reply(res, 503, "Cannot verify the access token right now. Try again.");
    } finally {
      introspected();
    }
    if (!grant) {
      return reply(res, 401, "Invalid or expired access token.", {
        "www-authenticate": `Bearer error="invalid_token", ${challenge}`,
      });
    }
    entry.token_id = grant.tokenId;

    const reading = bodyReads.take(grant.grantId);
    if (!reading) return busy(res);
    let raw: Awaited<ReturnType<typeof readBody>>;
    try {
      raw = await readBody(req, deps.bodyTimeoutMs ?? BODY_TIMEOUT_MS);
    } finally {
      reading();
    }
    if (raw === "too-large") return reply(res, 413, "Request body too large.");
    if (raw === "too-slow") return;
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(res, 400, "Parse error: Invalid JSON", {}, -32700);
    }
    entry.tool = logName(body);
    // The client may have left while we waited; its "close" event is then past.
    if (res.destroyed) return;
    const slot = slots.take(grant.grantId);
    if (!slot) return busy(res);
    res.once("close", slot);

    const backend = new GrantBackend({
      apiUrl: cfg.apiInternalUrl,
      serviceSecret: cfg.serviceSecret,
      tokenId: grant.tokenId,
      throttle: throttleFor(grant.grantId),
    });
    const server = createServer({ backend });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    // The only place a tool failure is visible: it is HTTP 200 like any result.
    const send = transport.send.bind(transport);
    transport.send = (message, options) => {
      if ("result" in message && message.result.isError === true) entry.toolError = true;
      return send(message, options);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return (req, res) => {
    const started = now();
    const entry: Entry = { token_id: null, tool: null, toolError: false };
    res.once("close", () => {
      // 499: the client went away before there was an answer.
      const status = res.headersSent ? res.statusCode : 499;
      log(
        JSON.stringify({
          ts: new Date(started).toISOString(),
          token_id: entry.token_id,
          tool: entry.tool,
          status: entry.toolError ? "tool_error" : status,
          duration_ms: now() - started,
        }),
      );
    });
    handle(req, res, entry).catch(() => {
      // Nothing of the error is logged or sent: it may quote request data.
      if (res.headersSent || res.destroyed) res.destroy();
      else reply(res, 500, "Internal error.", {}, -32603);
    });
  };
}
