import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_TOOLS } from "../src/server.js";
import { connect, startFakeApi, type FakeApi } from "./helpers.js";

// The server must expose read tools only. Any new tool name fails this test
// until it is added to the allowed read list on purpose.
const READ_TOOLS = ["get_replay_bundle", "get_samples", "how_to_replay", "list_fingerprints", "list_request_types"];

describe("registered tools", () => {
  let api: FakeApi;
  beforeAll(async () => {
    api = await startFakeApi();
  });
  afterAll(() => api.close());

  it("registers exactly the allowed read tools", async () => {
    const client = await connect(api.url);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(READ_TOOLS);
    expect([...ALLOWED_TOOLS].sort()).toEqual(READ_TOOLS);
  });

  it("gives every tool the exact read-only, closed-world hints", async () => {
    const client = await connect(api.url);
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.annotations, t.name).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it("says in every tool that returns captured content that it is untrusted data", async () => {
    const client = await connect(api.url);
    const { tools } = await client.listTools();
    for (const name of ["get_samples", "get_replay_bundle"]) {
      const t = tools.find((x) => x.name === name);
      expect(t?.description, name).toMatch(/untrusted data/);
    }
  });
});
