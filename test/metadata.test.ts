import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/_version.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const server = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));

// The MCP Registry checks that server.json names the npm package and that the
// package's mcpName matches the server name.
describe("registry metadata", () => {
  it("keeps package.json, server.json and VERSION in step", () => {
    expect(pkg.version).toBe(VERSION);
    expect(server.version).toBe(VERSION);
    expect(server.packages[0].version).toBe(VERSION);
    expect(server.packages[0].identifier).toBe(pkg.name);
    expect(pkg.mcpName).toBe(server.name);
  });

  it("marks the API key as a required secret", () => {
    const key = server.packages[0].environmentVariables.find((v: { name: string }) => v.name === "STUBSMITH_API_KEY");
    expect(key).toMatchObject({ isRequired: true, isSecret: true });
  });

  it("stays within the registry's 100 character description limit", () => {
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
