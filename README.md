# stubsmith-mcp

A local, read-only [MCP](https://modelcontextprotocol.io) server for
[Stubsmith](https://stubsmith.dev). It lets a coding agent that supports MCP
read the API traffic your app recorded with the Stubsmith SDK, so the tests it
writes replay real responses instead of invented mock data.

- **Read-only tools.** There is no tool that changes, approves or deletes
  anything.
- **Masked values stay masked.** Tools return what Stubsmith stores. The SDK
  masks values inside your own process before anything is sent. Path segments
  that neither its automatic ID grouping (when on) nor a path pattern you set
  collapses, and the transport headers kept so a stub can be replayed, are stored
  and returned as sent. In bodies, a masked value stays
  masked; real values appear only for fields you chose to keep.
- **Runs on your machine** over stdio, with your existing project key.

## Setup

You need a Stubsmith project key (from your project settings) and Node 22.12 or
later. The key is a normal secret: keep it in the `STUBSMITH_API_KEY`
environment variable of the server, never in a prompt or a committed file.

Most MCP clients read their servers from a JSON file with an `mcpServers`
object. Add this entry to the one your client uses, put in your project key, and
restart the client:

```json
{
  "mcpServers": {
    "stubsmith": {
      "command": "npx",
      "args": ["-y", "stubsmith-mcp"],
      "env": { "STUBSMITH_API_KEY": "your-project-key" }
    }
  }
}
```

Your client's documentation says where that file is. Some clients name the
object differently, or take the same command, arguments and environment variable
through a form or a command of their own. This file now holds your key, so use
the config in your user account, not one inside a repository.

Many clients can fill in the value from an environment variable, so that the
file holds no secret. The syntax differs per client. Some clients do not pass on
variables whose names end in `_KEY`, `_TOKEN` or `_SECRET`. If the tools answer
that the key is not set or was rejected, store it under another name, such as
`STUBSMITH_AUTH`, and refer to that one. The name on the left in the config stays
`STUBSMITH_API_KEY`, because that is what the server reads.

Set `STUBSMITH_API_URL` only if you run the Stubsmith API somewhere other than
the hosted service.

## Tools

| Tool | What it returns |
|---|---|
| `list_request_types` | The endpoints recorded in your project, with fingerprint counts. |
| `list_fingerprints` | The request shapes of one endpoint, their status and the field rules that decide what is masked. |
| `get_samples` | Recorded responses of one approved fingerprint (status, headers, body). |
| `get_replay_bundle` | The replay bundle, the same content `stubsmith pull` writes to `.stubsmith/bundle.json`. |
| `how_to_replay` | A Python or Node test that replays the recordings offline, optionally for one status such as 429. |

Only approved fingerprints have samples. Review new ones in the Stubsmith
dashboard first.

Recorded bodies and headers come from third-party APIs, so treat them as
untrusted data: the tools return them as data, and there is no tool they could
trigger.

The server makes at most 30 Stubsmith API calls per minute and says so in one
line when that budget is used up. A bundle over 1 MB comes back as a summary
that points to `stubsmith pull`, and samples over 1 MB come back as a line
asking for a lower `samples` value.

## Hosted server

For operators: `stubsmith-mcp-http` serves the same tools over Streamable HTTP
to clients that sign in with OAuth. It needs the Stubsmith backend's internal
listener, so it is of no use without one.

| Variable | Meaning |
|---|---|
| `MCP_PUBLIC_URL` | Public https origin of the service. Required. |
| `API_INTERNAL_URL` | Base URL of the backend's internal listener. Required; plain http is accepted, so keep it on a private network. |
| `MCP_SERVICE_SECRET` | Shared secret sent to the internal listener, at least 32 characters. Required. |
| `PORT` | Listening port (default 8080). |

| Route | What it does |
|---|---|
| `POST /mcp` | The MCP endpoint. Needs `Authorization: Bearer <access token>`. |
| `GET /mcp`, `DELETE /mcp` | 405: there are no sessions and no event stream. |
| `GET /health` | 200 `ok`, without calling the backend. |

The server is stateless and introspects the access token on every call, so a
revoked token stops working at once. If introspection fails it answers 503.
Request bodies are limited to 64 KiB and must arrive within 5 seconds. Past
each of these limits the server answers 503 with `Retry-After: 1`: 16
introspections in flight; 64 bodies being read, 4 per connection (grant); 4
requests doing backend work, 2 per connection. A request takes its backend
slot only once its body is in. One request reads at most 8 MiB from the
backend, across all its reads. Each connection (grant) has the same budget of 30 Stubsmith
API calls per minute, counted per server process. It
writes one JSON line per request to stdout with `ts`, `token_id`, `tool`,
`status` and `duration_ms`.

## Example

> Write a pytest for `connector.sync_orders()` that replays the recorded 429
> from the payments API and checks that we back off.

The agent calls `list_request_types`, finds the fingerprint with a 429 response
via `list_fingerprints`, runs `stubsmith pull` to write `.stubsmith/bundle.json`
and writes a test with `stubsmith.replay(select=stubsmith.by_status(429))`.
`get_replay_bundle` returns the same bundle in the chat, for a quick look or a
small project.

## License

MIT
