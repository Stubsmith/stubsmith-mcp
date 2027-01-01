# Changelog

## 0.1.1

All five tools now report `openWorldHint: false`, because they only read your
own Stubsmith project. Four of them reported `true` before.

## 0.1.0

First release: a local, read-only MCP server with five tools
(`list_request_types`, `list_fingerprints`, `get_samples`, `get_replay_bundle`,
`how_to_replay`), authenticated with the existing project key from
`STUBSMITH_API_KEY`. The package also contains `stubsmith-mcp-http`, the same
tools over Streamable HTTP, for operators of the Stubsmith backend.
