import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { Throttle } from "../src/throttle.js";
import * as fx from "./fixture.js";

export const KEY = "sk_live_SENTINEL_9d1f0c7e2b";

export type Mode = "ok" | "empty" | "no-approved" | "server-error" | "big" | "paged" | "all-pending" | "big-samples";

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
}

export interface FakeApi {
  url: string;
  requests: Recorded[];
  mode: Mode;
  close(): Promise<void>;
}

function send(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A fake Stubsmith API on 127.0.0.1 serving the fixture project; records every request. */
export async function startFakeApi(mode: Mode = "ok"): Promise<FakeApi> {
  const requests: Recorded[] = [];
  const state = { mode };
  const server: Server = createHttpServer((req: IncomingMessage, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    requests.push({
      method: req.method ?? "",
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      authorization: req.headers.authorization,
    });
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(res, 401, { error: "invalid or missing auth" });
    if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
    if (state.mode === "server-error") return send(res, 500, { error: "internal error" });
    const empty = state.mode === "empty";
    if (u.pathname === "/v1/request-types") {
      if (empty) return send(res, 200, { ok: true, request_types: [], total: 0, limit: 25, offset: 0 });
      if (state.mode === "paged") {
        // Two request types, one per page: the first is all pending, the second has an approved fingerprint.
        const offset = Number(u.searchParams.get("offset") ?? 0);
        const rows = offset === 0 ? [fx.PENDING_REQUEST_TYPE] : [fx.REQUEST_TYPE];
        return send(res, 200, { ok: true, request_types: rows, total: 2, limit: 1, offset });
      }
      if (state.mode === "all-pending") {
        return send(res, 200, { ok: true, request_types: [fx.PENDING_REQUEST_TYPE], total: 1, limit: 25, offset: 0 });
      }
      return send(res, 200, fx.REQUEST_TYPES_RESPONSE);
    }
    if (u.pathname === `/v1/request-types/${fx.REQUEST_TYPE.id}`) return send(res, 200, fx.REQUEST_TYPE_DETAIL);
    if (u.pathname.startsWith("/v1/request-types/")) return send(res, 404, { error: "not found" });
    if (u.pathname === "/v1/replay/bundle") {
      if (state.mode === "big") return send(res, 200, fx.BIG_BUNDLE);
      if (state.mode === "big-samples") return send(res, 200, fx.BIG_SAMPLES_BUNDLE);
      return send(res, 200, empty || state.mode === "no-approved" ? fx.EMPTY_BUNDLE : fx.BUNDLE);
    }
    res.writeHead(404, { "content-type": "text/html" });
    res.end("<html>not found</html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    get mode() {
      return state.mode;
    },
    set mode(m: Mode) {
      state.mode = m;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** An MCP client connected in memory to a fresh server. */
export async function connect(apiUrl: string, apiKey = KEY, throttle = new Throttle(1000)): Promise<Client> {
  const server = createServer({ config: { apiKey, apiUrl }, throttle });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

export interface ToolOutput {
  text: string;
  isError: boolean;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOutput> {
  const res = await client.callTool({ name, arguments: args });
  const content = Array.isArray(res.content) ? res.content : [];
  const text = content.map((c) => (c && typeof c === "object" && "text" in c ? String(c.text) : "")).join("\n");
  return { text, isError: res.isError === true };
}

/** One call of every tool, with arguments that reach the API where the tool calls it. */
export const EVERY_TOOL_CALL: Array<[string, Record<string, unknown>]> = [
  ["list_request_types", {}],
  ["list_fingerprints", { request_type_id: fx.REQUEST_TYPE.id }],
  ["get_samples", { request_type_id: fx.REQUEST_TYPE.id, fingerprint: fx.FP_APPROVED.fingerprint }],
  ["get_samples", { request_type_id: fx.REQUEST_TYPE.id, fingerprint: fx.FP_PENDING.id }],
  ["get_replay_bundle", {}],
  ["get_replay_bundle", { endpoints: ["POST /v1/charges"], samples: 3 }],
  ["how_to_replay", { status: 429 }],
];
