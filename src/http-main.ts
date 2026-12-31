/**
 * stubsmith-mcp-http: the hosted MCP server. Configured by MCP_PUBLIC_URL,
 * API_INTERNAL_URL, MCP_SERVICE_SECRET and PORT.
 */
import { createServer } from "node:http";
import { createHttpApp, readHttpConfig, type HttpConfig } from "./http.js";

/** Time a client has to send its whole request. */
const REQUEST_TIMEOUT_MS = 30_000;

function fail(line: string): never {
  process.stderr.write(`stubsmith-mcp-http: ${line}\n`);
  process.exit(1);
}

let config: HttpConfig;
try {
  config = readHttpConfig();
} catch (err) {
  fail(err instanceof Error ? err.message : "bad configuration.");
}

const server = createServer(createHttpApp(config));
server.requestTimeout = REQUEST_TIMEOUT_MS;
server.on("error", () => fail("could not listen on PORT."));
server.listen(config.port);

// docker stop sends SIGTERM to PID 1, which has no default handler there.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
