import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as msg from "../src/messages.js";
import { BUNDLE_INLINE_MAX_BYTES } from "../src/server.js";
import * as fx from "./fixture.js";
import { call, connect, EVERY_TOOL_CALL, startFakeApi, type FakeApi } from "./helpers.js";

// Tools return what the API stores. The fixture project holds masked values
// only; the real values the SDK replaced must never appear, and stored
// values must come through unchanged.
describe("masked data stays masked", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi();
  });
  afterAll(() => api.close());

  it("no unmasked fixture value appears in any tool output", async () => {
    // The originals are really in the recorded response; only masking keeps them out.
    for (const original of fx.ORIGINALS) expect(fx.RAW_CHARGE).toContain(original);
    for (const original of fx.ORIGINALS) expect(fx.STORED_CHARGE).not.toContain(original);
    const client = await connect(api.url);
    const all: string[] = [];
    for (const [name, args] of EVERY_TOOL_CALL) all.push((await call(client, name, args)).text);
    const joined = all.join("\n");
    for (const original of fx.ORIGINALS) expect(joined).not.toContain(original);
    // The stored placeholders do come through, so the data really was returned.
    for (const p of fx.PLACEHOLDERS) expect(joined).toContain(JSON.stringify(p).slice(1, -1));
  });

  it("list_request_types and list_fingerprints return the stored rows unchanged", async () => {
    const client = await connect(api.url);
    const types = JSON.parse((await call(client, "list_request_types")).text);
    expect(types.request_types).toEqual(fx.REQUEST_TYPES_RESPONSE.request_types);
    const fps = JSON.parse((await call(client, "list_fingerprints", { request_type_id: fx.REQUEST_TYPE.id })).text);
    const stored = fx.REQUEST_TYPE_DETAIL.fingerprints[0];
    expect(fps.fingerprints[0]).toMatchObject({
      id: stored?.id,
      fingerprint: stored?.fingerprint,
      status: stored?.status,
      key_paths: stored?.key_paths,
      field_rules: stored?.field_rules,
    });
  });

  it("get_samples returns the stored stub unchanged", async () => {
    const client = await connect(api.url);
    const r = await call(client, "get_samples", {
      request_type_id: fx.REQUEST_TYPE.id,
      fingerprint: fx.FP_APPROVED.id,
      samples: 5,
    });
    expect(r.isError).toBe(false);
    const out = JSON.parse(r.text);
    expect(out.stub).toEqual(fx.BUNDLE.endpoints[0]?.stubs[0]);
    const bundleReq = api.requests.filter((q) => q.path === "/v1/replay/bundle").at(-1);
    expect(bundleReq?.query).toEqual({ requestTypeId: fx.REQUEST_TYPE.id, samples: "5" });
  });

  it("get_replay_bundle returns the stored bundle unchanged", async () => {
    const client = await connect(api.url);
    const r = await call(client, "get_replay_bundle", {});
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual(fx.BUNDLE);
  });
});

// An agent cannot copy megabytes of tool output into a file reliably, so a
// large bundle comes back as a summary that points to `stubsmith pull`.
describe("bundle size guard", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi("big");
  });
  afterAll(() => api.close());

  it("returns a summary instead of a bundle over the inline limit", async () => {
    expect(JSON.stringify(fx.BIG_BUNDLE).length).toBeGreaterThan(BUNDLE_INLINE_MAX_BYTES);
    const client = await connect(api.url);
    const r = await call(client, "get_replay_bundle");
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^The replay bundle is 1\.\d MB \(1 endpoints, 12 stubs, 12 responses\)/);
    expect(r.text).toContain("stubsmith pull");
    expect(r.text.length).toBeLessThan(500);
  });

  it("returns a bundle under the limit in full", async () => {
    api.mode = "ok";
    const client = await connect(api.url);
    const r = await call(client, "get_replay_bundle");
    expect(JSON.parse(r.text)).toEqual(fx.BUNDLE);
    expect(r.text).not.toContain(msg.bundleTooLarge({ endpoints: 1, stubs: 1, variants: 2 }, 0).slice(0, 20));
  });
});

describe("samples size guard", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi("big-samples");
  });
  afterAll(() => api.close());

  it("returns one line asking for fewer samples instead of samples over the inline limit", async () => {
    const client = await connect(api.url);
    const r = await call(client, "get_samples", { request_type_id: fx.REQUEST_TYPE.id, fingerprint: fx.FP_APPROVED.id });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^These samples are 1\.\d MB at samples=3, too large to return here\./);
    expect(r.text).toContain("lower samples value");
    expect(r.text.length).toBeLessThan(500);
  });
});

// Captured content can carry instructions written by a third party. It is
// returned as data, and nothing in the server acts on it: no request other
// than the one GET the tool needs is made.
describe("prompt injection in captured content", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi();
  });
  afterAll(() => api.close());

  it("returns the instruction as data and triggers nothing", async () => {
    const client = await connect(api.url);
    api.requests.length = 0;
    const r = await call(client, "get_samples", {
      request_type_id: fx.REQUEST_TYPE.id,
      fingerprint: fx.FP_APPROVED.fingerprint,
    });
    expect(r.text).toContain(JSON.stringify(fx.INJECTION).slice(1, -1));
    expect(api.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `GET /v1/request-types/${fx.REQUEST_TYPE.id}`,
      "GET /v1/replay/bundle",
    ]);
  });

  it("only ever sends GET requests", async () => {
    const client = await connect(api.url);
    api.requests.length = 0;
    for (const [name, args] of EVERY_TOOL_CALL) await call(client, name, args);
    expect(api.requests.length).toBeGreaterThan(0);
    expect(new Set(api.requests.map((q) => q.method))).toEqual(new Set(["GET"]));
  });
});
