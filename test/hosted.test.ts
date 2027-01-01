import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GrantBackend } from "../src/grant.js";
import {
  BODY_MAX_BYTES,
  MAX_BODY_READS,
  MAX_BODY_READS_PER_GRANT,
  MAX_IN_FLIGHT,
  MAX_IN_FLIGHT_PER_GRANT,
  MAX_INTROSPECTIONS,
  readHttpConfig,
} from "../src/http.js";
import { Throttle } from "../src/throttle.js";
import * as msg from "../src/messages.js";
import { ALLOWED_TOOLS } from "../src/server.js";
import * as fx from "./fixture.js";
import { call, connect, EVERY_TOOL_CALL } from "./helpers.js";
import {
  CALL_LIST,
  connectHttp,
  LIST,
  METADATA,
  post,
  PUBLIC_URL,
  SECRET,
  startFakeInternal,
  startHosted,
  trickle,
  type FakeInternal,
  type Hosted,
} from "./hosted.helpers.js";

const TOKEN_A = "sst_at_SENTINEL_alpha";
const TOKEN_B = "sst_at_SENTINEL_bravo";
const TOKEN_A2 = "sst_at_SENTINEL_alpha_refreshed";
const LOG_KEYS = ["duration_ms", "status", "token_id", "tool", "ts"];

let internal: FakeInternal;
let hosted: Hosted;
let clock: number;

beforeAll(async () => {
  internal = await startFakeInternal();
});
afterAll(() => internal.close());
beforeEach(async () => {
  internal.reset();
  internal.tokens.set(TOKEN_A, { token_id: "tid-a", grant_id: "grant-a", active: true });
  internal.tokens.set(TOKEN_B, { token_id: "tid-b", grant_id: "grant-b", active: true });
  clock = Date.now();
  hosted = await startHosted(internal.url, () => clock);
});
afterEach(() => hosted.close());

describe("hosted transport", () => {
  it("lists exactly the read tools, each titled and with the exact read-only hints", async () => {
    const client = await connectHttp(hosted.url, TOKEN_A);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...ALLOWED_TOOLS].sort());
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.annotations, t.name).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it("challenges a request without a bearer token and introspects nothing", async () => {
    const attempts: Array<Record<string, string>> = [{}, { authorization: "Basic abc" }];
    for (const headers of attempts) {
      const res = await fetch(`${hosted.url}/mcp`, { method: "POST", headers, body: JSON.stringify(LIST) });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(`Bearer ${METADATA}`);
    }
    expect(internal.introspections).toEqual([]);
  });

  it("rejects an inactive token as invalid_token", async () => {
    const res = await post(hosted.url, LIST, "sst_at_unknown");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer error="invalid_token", ${METADATA}`);
  });

  it("introspects every request and caches nothing", async () => {
    expect((await post(hosted.url, LIST, TOKEN_A)).status).toBe(200);
    expect(internal.introspections).toHaveLength(1);
    expect(JSON.parse(internal.introspections[0]?.body ?? "")).toEqual({ token: TOKEN_A });
    internal.tokens.set(TOKEN_A, { token_id: "tid-a", grant_id: "grant-a", active: false });
    expect((await post(hosted.url, LIST, TOKEN_A)).status).toBe(401);
    expect(internal.introspections).toHaveLength(2);
  });

  it("answers 503 when introspection fails, with no fallback", async () => {
    internal.introspectStatus = 500;
    const res = await post(hosted.url, LIST, TOKEN_A);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
    const down = await startHosted("http://127.0.0.1:1");
    expect((await post(down.url, LIST, TOKEN_A)).status).toBe(503);
    await down.close();
  });

  it("turns a 401 on the read into the reconnect line", async () => {
    internal.expireReads = true;
    const client = await connectHttp(hosted.url, TOKEN_A);
    for (const [name, args] of EVERY_TOOL_CALL) {
      if (name === "how_to_replay") continue;
      expect(await call(client, name, args), name).toEqual({ text: msg.RECONNECT, isError: true });
    }
  });

  it("reads with the service secret and token id, never the bearer token", async () => {
    const client = await connectHttp(hosted.url, TOKEN_A);
    for (const [name, args] of EVERY_TOOL_CALL) await call(client, name, args);
    expect(internal.reads.length).toBeGreaterThan(4);
    for (const r of internal.reads) {
      expect(r.method).toBe("GET");
      expect(r.path).toMatch(/^\/internal\/mcp\/v1\//);
      expect(r.headers["x-service-secret"]).toBe(SECRET);
      expect(r.headers["x-mcp-token-id"]).toBe("tid-a");
      expect(r.headers.authorization).toBeUndefined();
      expect(JSON.stringify(r)).not.toContain(TOKEN_A);
    }
  });

  it("throttles per grant, across access tokens, and forgets idle grants", async () => {
    const a = await connectHttp(hosted.url, TOKEN_A);
    for (let i = 0; i < 30; i++) expect((await call(a, "list_request_types")).isError).toBe(false);
    expect(await call(a, "list_request_types")).toEqual({ text: msg.throttled(60), isError: true });

    const b = await connectHttp(hosted.url, TOKEN_B);
    expect((await call(b, "list_request_types")).isError).toBe(false);

    internal.tokens.set(TOKEN_A2, { token_id: "tid-a2", grant_id: "grant-a", active: true });
    const refreshed = await connectHttp(hosted.url, TOKEN_A2);
    expect(await call(refreshed, "get_replay_bundle")).toEqual({ text: msg.throttled(60), isError: true });

    clock += 121_000;
    expect((await call(refreshed, "list_request_types")).isError).toBe(false);
  });

  it("returns the same bundle text as the stdio path", async () => {
    const stdio = await connect(internal.url);
    const http = await connectHttp(hosted.url, TOKEN_A);
    // Unsorted endpoints, stubs and statuses, repeated across the parts, so merge and sort both matter.
    const endpoint = fx.BUNDLE.endpoints[0]!;
    const stub = endpoint.stubs[0]!;
    const messy = (q: URLSearchParams) => ({
      ...fx.BUNDLE,
      cursor: q.get("path") === "/v1/a" ? "900" : "1000",
      truncated: { [q.get("path") ?? "all"]: 1 },
      project_settings: { group_ids_in_paths: q.get("path") === "/v1/a" },
      endpoints: [
        {
          ...endpoint,
          path_template: q.get("path") ?? "/v1/z",
          stubs: [
            { ...stub, fingerprint: "zz", degraded: true, variants: [...stub.variants].reverse() },
            { ...stub, fingerprint: "aa" },
          ],
        },
        endpoint,
      ],
    });
    const cases: Array<Record<string, unknown>> = [
      {},
      { samples: 1 },
      { endpoints: ["POST /v1/charges"], samples: 3 },
      { endpoints: ["post /v1/b", "GET /v1/a"], samples: "all" },
      { samples: 2 },
      { endpoints: ["nonsense"] },
    ];
    for (const bundle of [() => fx.BUNDLE, messy, () => fx.EMPTY_BUNDLE, () => fx.BIG_BUNDLE]) {
      internal.bundle = bundle;
      for (const args of cases) {
        const expected = await call(stdio, "get_replay_bundle", args);
        // Guards the comparison: only the malformed endpoint may fail among these.
        if (!("samples" in args)) expect(expected.isError).toBe("endpoints" in args);
        const start = internal.reads.length;
        expect(await call(http, "get_replay_bundle", args)).toEqual(expected);
        for (const r of internal.reads.slice(start)) expect(r.path).toBe("/internal/mcp/v1/replay/bundle");
      }
      clock += 121_000;
    }
  });

  it("stops reading at 8 MiB per tool call, all bundle parts together", async () => {
    const tooLarge = { text: "Bundle response exceeded 8 MiB; narrow with endpoints.", isError: true };
    const client = await connectHttp(hosted.url, TOKEN_A);
    internal.bundle = () => `{"endpoints":[],"pad":"${"x".repeat(8 * 1024 * 1024)}"}`;
    expect(await call(client, "get_replay_bundle")).toEqual(tooLarge);

    // Each part fits alone; the two together do not.
    internal.bundle = () => `{"endpoints":[],"pad":"${"x".repeat(5 * 1024 * 1024)}"}`;
    expect(await call(client, "get_replay_bundle", { endpoints: ["GET /v1/a"] })).not.toEqual(tooLarge);
    expect(await call(client, "get_replay_bundle", { endpoints: ["GET /v1/a", "GET /v1/b"] })).toEqual(tooLarge);
  });

  it("caps backend work at MAX_IN_FLIGHT, and per grant, then serves again", async () => {
    for (const [tok, id] of [["sst_at_SENTINEL_c", "c"], ["sst_at_SENTINEL_d", "d"]] as const) {
      internal.tokens.set(tok, { token_id: `tid-${id}`, grant_id: `grant-${id}`, active: true });
    }
    let release!: () => void;
    internal.hold = new Promise((r) => (release = r));
    const busy = (res: Response) => [res.status, res.headers.get("retry-after")];

    // One grant gets MAX_IN_FLIGHT_PER_GRANT slots, the next of its calls waits outside.
    const heldA = Array.from({ length: MAX_IN_FLIGHT_PER_GRANT }, () => post(hosted.url, CALL_LIST, TOKEN_A));
    while (internal.reads.length < MAX_IN_FLIGHT_PER_GRANT) await new Promise((r) => setTimeout(r, 5));
    expect(busy(await post(hosted.url, CALL_LIST, TOKEN_A))).toEqual([503, "1"]);
    expect(MAX_IN_FLIGHT_PER_GRANT).toBeLessThan(MAX_IN_FLIGHT);

    // Other grants fill the rest; past MAX_IN_FLIGHT everyone waits.
    const heldB = post(hosted.url, CALL_LIST, TOKEN_B);
    const heldC = post(hosted.url, CALL_LIST, "sst_at_SENTINEL_c");
    while (internal.reads.length < MAX_IN_FLIGHT) await new Promise((r) => setTimeout(r, 5));
    expect(busy(await post(hosted.url, CALL_LIST, "sst_at_SENTINEL_d"))).toEqual([503, "1"]);
    expect(internal.reads).toHaveLength(MAX_IN_FLIGHT);

    release();
    for (const res of await Promise.all([...heldA, heldB, heldC])) expect(res.status).toBe(200);
    expect((await post(hosted.url, CALL_LIST, "sst_at_SENTINEL_d")).status).toBe(200);
  });

  it("holds no slot for a client that sends its body slowly, and drops it", async () => {
    await hosted.close();
    hosted = await startHosted(internal.url, () => clock, 300);
    const slow = Array.from({ length: MAX_IN_FLIGHT + 1 }, () => trickle(hosted.url, TOKEN_A));
    while (internal.introspections.length < slow.length) await new Promise((r) => setTimeout(r, 5));
    // Every slow request has passed introspection and sits in its body.
    const res = await post(hosted.url, CALL_LIST, TOKEN_B);
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("request_types");
    const started = Date.now();
    await Promise.all(slow.map((s) => s.done));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(internal.reads.every((r) => r.headers["x-mcp-token-id"] === "tid-b")).toBe(true);
  });

  it("bounds bodies being read, per grant and overall, so parked sockets cannot pile up", async () => {
    await hosted.close();
    hosted = await startHosted(internal.url, () => clock, 3_000);
    const sockets: Array<ReturnType<typeof trickle>> = [];
    const settled = (n: number) => sockets.slice(n).map((s) => s.done);
    try {
      // One grant: past MAX_BODY_READS_PER_GRANT its extra sockets are turned away at once, whichever they are.
      const closed: string[] = [];
      for (let i = 0; i < MAX_BODY_READS_PER_GRANT + 3; i++) {
        const s = trickle(hosted.url, TOKEN_A);
        sockets.push(s);
        void s.done.then((line) => closed.push(line));
      }
      while (closed.length < 3) await new Promise((r) => setTimeout(r, 5));
      expect(closed).toHaveLength(3);
      for (const line of closed) expect(line).toMatch(/^HTTP\/1\.1 503/);
      expect((await post(hosted.url, CALL_LIST, TOKEN_B)).status).toBe(200);

      // Many grants: past MAX_BODY_READS overall, even a fresh grant is turned away. They come one
      // grant at a time: a burst past MAX_INTROSPECTIONS is turned away before it is introspected.
      const grants = MAX_BODY_READS / MAX_BODY_READS_PER_GRANT;
      for (let g = 0; g < grants; g++) {
        const tok = `sst_at_SENTINEL_many_${g}`;
        internal.tokens.set(tok, { token_id: `tid-m${g}`, grant_id: `grant-m${g}`, active: true });
        const before = internal.introspections.length;
        for (let i = 0; i < MAX_BODY_READS_PER_GRANT; i++) sockets.push(trickle(hosted.url, tok));
        while (internal.introspections.length < before + MAX_BODY_READS_PER_GRANT) await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 50));
      const extra = await post(hosted.url, CALL_LIST, TOKEN_B);
      expect([extra.status, extra.headers.get("retry-after")]).toEqual([503, "1"]);
      // Grant A's reads plus the new grants' exceed MAX_BODY_READS by exactly one grant's worth, all turned away.
      const lines = await Promise.all(settled(MAX_BODY_READS_PER_GRANT + 3));
      expect(lines.filter((l) => /^HTTP\/1\.1 503/.test(l))).toHaveLength(MAX_BODY_READS_PER_GRANT);
    } finally {
      for (const s of sockets) s.socket.destroy();
    }
  });

  it("caps introspections in flight, so junk tokens cannot flood the api", async () => {
    let release!: () => void;
    internal.holdIntrospect = new Promise((r) => (release = r));
    const junk = Array.from({ length: MAX_INTROSPECTIONS }, (_, i) => post(hosted.url, LIST, `junk_${i}`));
    while (internal.introspections.length < MAX_INTROSPECTIONS) await new Promise((r) => setTimeout(r, 5));
    const extra = await post(hosted.url, LIST, TOKEN_A);
    expect([extra.status, extra.headers.get("retry-after")]).toEqual([503, "1"]);
    expect(internal.introspections).toHaveLength(MAX_INTROSPECTIONS);
    release();
    for (const res of await Promise.all(junk)) expect(res.status).toBe(401);
    expect((await post(hosted.url, LIST, TOKEN_A)).status).toBe(200);
  });

  it("reads at most 8 MiB per request, across every read of a tool call", async () => {
    const backend = new GrantBackend({ apiUrl: internal.url, serviceSecret: SECRET, tokenId: "tid-a", throttle: new Throttle() });
    internal.bundle = () => `{"ok":true,"pad":"${"x".repeat(5 * 1024 * 1024)}"}`;
    expect((await backend.get("/v1/replay/bundle")).ok).toBe(true);
    await expect(backend.get("/v1/replay/bundle")).rejects.toThrow("Stubsmith response exceeded 8 MiB.");
  });

  it("routes: health calls nothing, no stream, no sessions, small bodies only", async () => {
    const health = await fetch(`${hosted.url}/health`);
    expect([health.status, await health.text()]).toEqual([200, "ok"]);
    for (const method of ["GET", "DELETE"]) expect((await fetch(`${hosted.url}/mcp`, { method })).status).toBe(405);
    expect((await fetch(`${hosted.url}/other`)).status).toBe(404);
    expect(internal.introspections).toEqual([]);
    expect((await post(hosted.url, "x".repeat(BODY_MAX_BYTES + 1), TOKEN_A)).status).toBe(413);
    // Refused on its Content-Length, before any introspection.
    expect(internal.introspections).toEqual([]);
    expect(BODY_MAX_BYTES).toBe(64 * 1024);
    expect((await post(hosted.url, "x".repeat(BODY_MAX_BYTES), TOKEN_A)).status).toBe(400);
    expect((await post(hosted.url, "not json", TOKEN_A)).status).toBe(400);
    expect(internal.reads).toEqual([]);
  });

  it("logs one line of five keys per request and nothing sensitive", async () => {
    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const spies = [
      vi.spyOn(process.stdout, "write").mockImplementation(capture),
      vi.spyOn(process.stderr, "write").mockImplementation(capture),
    ];
    try {
      const client = await connectHttp(hosted.url, TOKEN_A);
      await client.listTools();
      await call(client, "list_fingerprints", { request_type_id: fx.REQUEST_TYPE.id });
      await call(client, "get_samples", { request_type_id: fx.REQUEST_TYPE.id, fingerprint: fx.FP_APPROVED.fingerprint });
      await call(client, "get_replay_bundle");
      await call(client, "list_fingerprints", { request_type_id: "nope" });
      await call(client, `tool_${TOKEN_A}`);
      await post(hosted.url, { jsonrpc: "2.0", id: 9, method: `method/${TOKEN_A}` }, TOKEN_A);
      await post(hosted.url, "not json", TOKEN_A);
      await post(hosted.url, LIST, "sst_at_SENTINEL_unknown");
    } finally {
      for (const s of spies) s.mockRestore();
    }
    // initialize, initialized, the GET the client tries, then the nine requests above
    await vi.waitFor(() => expect(hosted.lines).toHaveLength(12));

    const entries = hosted.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    for (const e of entries) expect(Object.keys(e).sort()).toEqual(LOG_KEYS);
    const summary = entries.map((e) => `${String(e.tool)} ${String(e.status)} ${String(e.token_id)}`).sort();
    expect(summary).toEqual(
      [
        "initialize 200 tid-a",
        "notifications/initialized 202 tid-a",
        "null 405 null",
        "tools/list 200 tid-a",
        "list_fingerprints 200 tid-a",
        "get_samples 200 tid-a",
        "get_replay_bundle 200 tid-a",
        "list_fingerprints tool_error tid-a",
        "other tool_error tid-a",
        "other 200 tid-a",
        "null 400 tid-a",
        "null 401 null",
      ].sort(),
    );
    const sentinels = ["SENTINEL", TOKEN_A, SECRET, ...fx.PLACEHOLDERS, fx.INJECTION, "ch_1", fx.REQUEST_TYPE.id, "nope"];
    for (const line of [...hosted.lines, ...written]) {
      for (const s of sentinels) expect(line).not.toContain(s);
    }
  });
});

describe("hosted config", () => {
  const env = { MCP_PUBLIC_URL: `${PUBLIC_URL}/`, API_INTERNAL_URL: "http://api:3001", MCP_SERVICE_SECRET: SECRET };

  it("reads the environment, with port 8080 by default", () => {
    expect(readHttpConfig(env)).toEqual({
      publicUrl: PUBLIC_URL,
      apiInternalUrl: "http://api:3001",
      serviceSecret: SECRET,
      port: 8080,
    });
  });

  it("refuses a missing or bad value, naming the variable and not the value", () => {
    const bad: Array<[string, string]> = [
      ["MCP_SERVICE_SECRET", ""],
      ["MCP_SERVICE_SECRET", "short_SENTINEL"],
      ["MCP_PUBLIC_URL", ""],
      ["MCP_PUBLIC_URL", "http://SENTINEL.example.test"],
      ["API_INTERNAL_URL", ""],
      ["API_INTERNAL_URL", "SENTINEL"],
      ["PORT", "SENTINEL"],
    ];
    for (const [name, value] of bad) {
      let message = "";
      try {
        readHttpConfig({ ...env, [name]: value });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, `${name}=${value}`).toContain(name);
      expect(message).not.toContain("SENTINEL");
    }
  });
});
