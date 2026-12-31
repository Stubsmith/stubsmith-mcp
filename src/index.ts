/**
 * stubsmith-mcp: a local stdio MCP server. Reads STUBSMITH_API_KEY (and
 * optionally STUBSMITH_API_URL) from the environment the agent starts it with.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

export { ALLOWED_TOOLS, createServer } from "./server.js";

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

// Run only when executed as the bin, not when imported (tests import createServer).
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main().catch(() => {
    process.stderr.write("stubsmith-mcp: could not start the stdio transport.\n");
    process.exit(1);
  });
}
