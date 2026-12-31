import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { connect as connectSocket, type AddressInfo, type Socket } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpApp, type HttpConfig } from "../src/http.js";
import * as fx from "./fixture.js";
import { KEY } from "./helpers.js";

export const SECRET = "svc_SENTINEL_0123456789abcdef0123456789";
export const PUBLIC_URL = "https://mcp.example.test";
export const METADATA = `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`;

export async function listen(handler: RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

export interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface Token {
  token_id: string;
  grant_id: string;
  active: boolean;
}

export interface FakeInternal {
  url: string;
  tokens: Map<string, Token>;
  introspections: Seen[];
  reads: Seen[];
  /** Answer every read with 401, as for a token that expired after introspection. */
  expireReads: boolean;
  introspectStatus: number;
  bundle: (query: URLSearchParams) => unknown;
  /** When set, internal reads answer only after this resolves. */
  hold: Promise<void> | null;
  /** When set, introspection answers only after this resolves. */
  holdIntrospect: Promise<void> | null;
  reset(): void;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

/**
 * The internal listener on 127.0.0.1 serving the fixture project. It also
 * answers the public /v1 routes for the fixture key, so the stdio path can be
 * compared against the very same data.
 */
export async function startFakeInternal(): Promise<FakeInternal> {
  const fake = {
    tokens: new Map<string, Token>(),
    introspections: [] as Seen[],
    reads: [] as Seen[],
    expireReads: false,
    introspectStatus: 200,
    bundle: (() => fx.BUNDLE) as (query: URLSearchParams) => unknown,
    hold: null as Promise<void> | null,
    holdIntrospect: null as Promise<void> | null,
    reset() {
      fake.tokens.clear();
      fake.introspections.length = 0;
      fake.reads.length = 0;
      fake.expireReads = false;
      fake.introspectStatus = 200;
      fake.bundle = () => fx.BUNDLE;
      fake.hold = null;
      fake.holdIntrospect = null;
    },
  };
  const server = await listen((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", async () => {
      const u = new URL(req.url ?? "/", "http://x");
      const seen: Seen = {
        method: req.method ?? "",
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        headers: req.headers,
        body,
      };
      const internal = u.pathname.startsWith("/internal/");
      if (internal && req.headers["x-service-secret"] !== SECRET) return send(res, 401, { error: "unauthorized" });
      if (u.pathname === "/internal/oauth/introspect" && req.method === "POST") {
        fake.introspections.push(seen);
        if (fake.holdIntrospect) await fake.holdIntrospect;
        if (fake.introspectStatus !== 200) return send(res, fake.introspectStatus, { error: "boom" });
        const token = fake.tokens.get((JSON.parse(body) as { token: string }).token);
        if (!token?.active) return send(res, 200, { active: false });
        return send(res, 200, { ...token, project_id: "p-1", org_id: "o-1", client_id: "c-1", scope: "read", exp: 4_000_000_000 });
      }
      let path = u.pathname;
      if (internal) {
        fake.reads.push(seen);
        if (fake.hold) await fake.hold;
        const id = req.headers["x-mcp-token-id"];
        const known = [...fake.tokens.values()].some((t) => t.token_id === id);
        if (fake.expireReads || !known) return send(res, 401, { error: "invalid or expired token" });
        if (!path.startsWith("/internal/mcp/")) return send(res, 403, { error: "forbidden" });
        path = path.slice("/internal/mcp".length);
      } else if (req.headers.authorization !== `Bearer ${KEY}`) {
        return send(res, 401, { error: "invalid or missing auth" });
      }
      if (path === "/v1/request-types") return send(res, 200, fx.REQUEST_TYPES_RESPONSE);
      if (path === `/v1/request-types/${fx.REQUEST_TYPE.id}`) return send(res, 200, fx.REQUEST_TYPE_DETAIL);
      if (path === "/v1/replay/bundle") return send(res, 200, fake.bundle(u.searchParams));
      return send(res, 404, { error: "not found" });
    });
  });
  return Object.assign(fake, { url: server.url, close: server.close });
}

export interface Hosted {
  url: string;
  lines: string[];
  close(): Promise<void>;
}

export async function startHosted(apiInternalUrl: string, now?: () => number, bodyTimeoutMs?: number): Promise<Hosted> {
  const config: HttpConfig = { publicUrl: PUBLIC_URL, apiInternalUrl, serviceSecret: SECRET, port: 0 };
  const lines: string[] = [];
  const deps = { log: (line: string) => lines.push(line), ...(now ? { now } : {}), ...(bodyTimeoutMs ? { bodyTimeoutMs } : {}) };
  const server = await listen(createHttpApp(config, deps));
  return { ...server, lines };
}

export async function connectHttp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

/** A bare POST /mcp, as a client would send it. */
export function post(url: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
export const CALL_LIST = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_request_types", arguments: {} } };

/**
 * A raw POST /mcp that sends its headers and one byte of a 1000-byte body,
 * then nothing. Resolves with the status line once the server answers or
 * drops it, which the caller may never wait for.
 */
export function trickle(url: string, token: string): { socket: Socket; done: Promise<string> } {
  const u = new URL(url);
  const socket = connectSocket(Number(u.port), u.hostname);
  let data = "";
  const done = new Promise<string>((resolve) => {
    socket.on("data", (d) => (data += String(d)));
    socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
    socket.on("error", () => undefined);
  });
  socket.write(
    `POST /mcp HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\n` +
      "accept: application/json, text/event-stream\r\ncontent-length: 1000\r\n\r\n{",
  );
  return { socket, done };
}
