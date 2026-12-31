import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as msg from "../src/messages.js";
import { CALLS_PER_MINUTE, Throttle } from "../src/throttle.js";
import { call, connect, startFakeApi, type FakeApi } from "./helpers.js";

describe("Throttle", () => {
  it("grants the limit per minute, then refuses with the wait, then frees up", () => {
    let now = 1_000_000;
    const t = new Throttle(3, () => now);
    expect([t.take(), t.take(), t.take()]).toEqual([null, null, null]);
    now += 20_000;
    expect(t.take()).toBe(40);
    now += 40_000;
    expect(t.take()).toBe(null);
  });

  it("reserves several calls all or nothing", () => {
    const now = 0;
    const t = new Throttle(3, () => now);
    expect(t.take(2)).toBe(null);
    expect(t.take(2)).not.toBe(null);
    expect(t.take(1)).toBe(null);
  });
});

describe("API call budget", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi();
  });
  afterAll(() => api.close());

  it(`allows ${CALLS_PER_MINUTE} API calls per minute, then answers with one line and calls nothing`, async () => {
    let now = 5_000_000;
    const client = await connect(api.url, undefined, new Throttle(CALLS_PER_MINUTE, () => now));
    api.requests.length = 0;
    for (let i = 0; i < CALLS_PER_MINUTE; i++) {
      expect((await call(client, "list_request_types")).isError).toBe(false);
    }
    expect(api.requests).toHaveLength(CALLS_PER_MINUTE);
    const refused = await call(client, "list_request_types");
    expect(refused).toEqual({ text: msg.throttled(60), isError: true });
    expect(api.requests).toHaveLength(CALLS_PER_MINUTE);
    // how_to_replay makes no API call, so it is never throttled.
    expect((await call(client, "how_to_replay")).isError).toBe(false);
    now += 60_000;
    expect((await call(client, "list_request_types")).isError).toBe(false);
  });

  it("get_replay_bundle reserves one call per endpoint and fetches nothing when the budget is short", async () => {
    const now = 7_000_000;
    const client = await connect(api.url, undefined, new Throttle(3, () => now));
    api.requests.length = 0;
    // 1 call used, 2 left
    expect((await call(client, "list_request_types")).isError).toBe(false);
    const three = ["POST /v1/charges", "GET /v1/a", "GET /v1/b"];
    const refused = await call(client, "get_replay_bundle", { endpoints: three });
    expect(refused).toEqual({ text: msg.throttled(60), isError: true });
    expect(api.requests.filter((q) => q.path === "/v1/replay/bundle")).toHaveLength(0);
    // Two endpoints fit exactly, and use up the budget.
    expect((await call(client, "get_replay_bundle", { endpoints: three.slice(0, 2) })).isError).toBe(false);
    expect(api.requests.filter((q) => q.path === "/v1/replay/bundle")).toHaveLength(2);
    // The unfiltered bundle still costs one call.
    expect((await call(client, "get_replay_bundle")).isError).toBe(true);
    expect(api.requests.filter((q) => q.path === "/v1/replay/bundle")).toHaveLength(2);
  });

  it("the default budget is 30 calls per minute", () => {
    expect(CALLS_PER_MINUTE).toBe(30);
  });
});
