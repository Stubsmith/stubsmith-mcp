import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Throttle } from "../src/throttle.js";
import { call, connect, EVERY_TOOL_CALL, KEY, startFakeApi, type FakeApi, type Mode } from "./helpers.js";

// The API key must never show up in tool output, errors or logs. Every tool
// runs against every outcome with a fake key, and everything written is
// searched for it.
describe("API key secrecy", () => {
  let api: FakeApi;
  let written: string[];
  beforeAll(async () => {
    api = await startFakeApi();
  });
  afterAll(() => api.close());
  beforeEach(() => {
    written = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(capture);
    vi.spyOn(process.stderr, "write").mockImplementation(capture);
    for (const m of ["log", "error", "warn", "info", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(" ")));
    }
  });
  afterEach(() => vi.restoreAllMocks());

  async function runAll(apiUrl: string, key: string, throttle?: Throttle): Promise<string[]> {
    const client = await connect(apiUrl, key, throttle);
    const out: string[] = [];
    for (const [name, args] of EVERY_TOOL_CALL) {
      const r = await call(client, name, args);
      out.push(r.text);
    }
    return out;
  }

  const modes: Mode[] = ["ok", "empty", "no-approved", "server-error"];
  for (const mode of modes) {
    it(`never outputs the key (API mode ${mode})`, async () => {
      api.mode = mode;
      api.requests.length = 0;
      const out = await runAll(api.url, KEY);
      // The key was really used, so its absence from the output means something.
      expect(api.requests.some((r) => r.authorization === `Bearer ${KEY}`)).toBe(true);
      for (const s of [...out, ...written]) expect(s).not.toContain(KEY);
    });
  }

  it("never outputs a key the API rejects (401)", async () => {
    api.mode = "ok";
    const wrong = `${KEY}_WRONG`;
    const out = await runAll(api.url, wrong);
    expect(out[0]).toMatch(/HTTP 401/);
    for (const s of [...out, ...written]) expect(s).not.toContain(wrong);
  });

  it("never outputs the key when the API is unreachable or not found", async () => {
    const closed = await startFakeApi();
    await closed.close();
    const unreachable = await runAll(closed.url, KEY);
    expect(unreachable[0]).toMatch(/Could not reach/);
    const notFound = await runAll(`${api.url}/wrong-prefix`, KEY);
    expect(notFound[0]).toMatch(/No Stubsmith API answered/);
    for (const s of [...unreachable, ...notFound, ...written]) expect(s).not.toContain(KEY);
  });

  it("never outputs the key when throttled or when the URL is refused", async () => {
    const throttled = await runAll(api.url, KEY, new Throttle(0));
    expect(throttled[0]).toMatch(/API calls per minute/);
    const insecure = await runAll("http://api.example.com", KEY);
    expect(insecure[0]).toMatch(/Refusing to send/);
    for (const s of [...throttled, ...insecure, ...written]) expect(s).not.toContain(KEY);
  });
});
