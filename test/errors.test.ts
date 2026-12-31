import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as msg from "../src/messages.js";
import * as fx from "./fixture.js";
import { call, connect, EVERY_TOOL_CALL, KEY, startFakeApi, type FakeApi } from "./helpers.js";

describe("errors are one clear line", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi();
  });
  afterAll(() => api.close());
  beforeEach(() => {
    api.mode = "ok";
    api.requests.length = 0;
  });

  it("missing key: every API tool says to set STUBSMITH_API_KEY and calls nothing", async () => {
    const client = await connect(api.url, "");
    for (const [name, args] of EVERY_TOOL_CALL) {
      if (name === "how_to_replay") continue;
      const r = await call(client, name, args);
      expect(r, name).toEqual({ text: msg.MISSING_KEY, isError: true });
    }
    expect(api.requests).toEqual([]);
  });

  it("wrong key: the 401 line, for the direct calls and the bundle", async () => {
    const client = await connect(api.url, "sk_wrong");
    for (const [name, args] of EVERY_TOOL_CALL) {
      if (name === "how_to_replay") continue;
      const r = await call(client, name, args);
      expect(r, name).toEqual({ text: msg.WRONG_KEY, isError: true });
    }
  });

  it("empty project: list_request_types says to record traffic first", async () => {
    api.mode = "empty";
    const client = await connect(api.url);
    expect(await call(client, "list_request_types")).toEqual({ text: msg.EMPTY_PROJECT, isError: false });
    expect(await call(client, "get_replay_bundle")).toEqual({ text: msg.NO_APPROVED, isError: false });
  });

  it("partial project: an empty bundle says to approve fingerprints", async () => {
    api.mode = "no-approved";
    const client = await connect(api.url);
    expect(await call(client, "get_replay_bundle")).toEqual({ text: msg.NO_APPROVED, isError: false });
  });

  it("partial project: the nothing-approved note only when the page holds the whole project", async () => {
    const client = await connect(api.url);
    // fixture: one request type with an approved fingerprint, on one page
    expect((await call(client, "list_request_types")).text).not.toContain(msg.NO_APPROVED);
    api.mode = "paged";
    // page 1 of 2 is all pending, but page 2 has an approved fingerprint: no note
    expect((await call(client, "list_request_types", { limit: 1 })).text).not.toContain(msg.NO_APPROVED);
    expect((await call(client, "list_request_types", { limit: 1, offset: 1 })).text).not.toContain(msg.NO_APPROVED);
  });

  it("partial project: a whole project with nothing approved gets the note", async () => {
    api.mode = "all-pending";
    const client = await connect(api.url);
    const res = await call(client, "list_request_types");
    expect(res.isError).toBe(false);
    expect(res.text.startsWith(msg.NO_APPROVED)).toBe(true);
  });

  it("pending fingerprint: get_samples points to Review and fetches no bundle", async () => {
    const client = await connect(api.url);
    const r = await call(client, "get_samples", { request_type_id: fx.REQUEST_TYPE.id, fingerprint: fx.FP_PENDING.id });
    expect(r).toEqual({ text: msg.notApproved(fx.FP_PENDING.fingerprint, "pending"), isError: true });
    expect(api.requests.some((q) => q.path === "/v1/replay/bundle")).toBe(false);
  });

  it("unknown request type: the API's own error, one line", async () => {
    const client = await connect(api.url);
    const r = await call(client, "list_fingerprints", { request_type_id: "nope" });
    expect(r).toEqual({ text: "Stubsmith API error (HTTP 404): not found.", isError: true });
  });

  it("server error: one line with the status", async () => {
    api.mode = "server-error";
    const client = await connect(api.url, KEY);
    expect((await call(client, "list_request_types")).text).toBe("Stubsmith API error (HTTP 500): internal error.");
    expect((await call(client, "get_replay_bundle")).text).toBe("Stubsmith API error (HTTP 500).");
  });
});
