/**
 * What the tools need from Stubsmith, and the stdio implementation of it: the
 * few read endpoints, with the project key as a bearer token. Only GET
 * requests exist in this file, and nothing here writes.
 */
import { pullBundle, type PullBundleResult } from "stubsmith";
import { VERSION } from "./_version.js";
import { checkApiUrl, type Config } from "./config.js";
import * as msg from "./messages.js";
import type { Throttle } from "./throttle.js";

const TIMEOUT_MS = 30_000;

/** A failure with a line meant for the user. The line never contains the key. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

export type Query = Record<string, string | number | undefined>;

export interface BundleOptions {
  endpoints?: string[];
  samples?: number | "all";
}

/** Where the tools read from. Both calls are throttled and fail with a UserError. */
export interface Backend {
  get(path: string, query?: Query): Promise<Record<string, unknown>>;
  bundle(opts: BundleOptions): Promise<PullBundleResult>;
}

/** "?a=1&b=2" without the unset values, or "". */
export function queryString(query: Query): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
  return [...params].length > 0 ? `?${params.toString()}` : "";
}

/** Map an error thrown by the SDK's pullBundle to a user line, keeping only messages known to be key-free. */
function pullError(err: unknown, api: Api): UserError {
  const m = err instanceof Error ? err.message : "";
  if (m.startsWith("HTTP 401")) return new UserError(msg.WRONG_KEY);
  if (m.startsWith("HTTP 404")) return new UserError(msg.apiNotFound(api.origin()));
  if (m.startsWith("Network error")) return new UserError(msg.unreachable(api.origin()));
  const status = /^HTTP (\d{3})/.exec(m);
  if (status) return new UserError(`Stubsmith API error (HTTP ${status[1]}).`);
  if (m.startsWith("samples ") || m.startsWith("endpoint must be") || m.startsWith("Bundle response exceeded")) {
    return new UserError(m);
  }
  return new UserError("Could not fetch the replay bundle. Retry, or narrow it with endpoints.");
}

export class Api implements Backend {
  constructor(
    private readonly config: Config,
    private readonly throttle: Throttle,
  ) {}

  /** Throws a UserError unless a key is set and the URL may carry it. */
  ready(): Config {
    if (!this.config.apiKey) throw new UserError(msg.MISSING_KEY);
    const bad = checkApiUrl(this.config.apiUrl);
    if (bad) throw new UserError(bad);
    return this.config;
  }

  /** Reserve `n` API calls, or throw the throttle line. */
  reserve(n = 1): void {
    const wait = this.throttle.take(n);
    if (wait !== null) throw new UserError(msg.throttled(wait));
  }

  origin(): string {
    try {
      return new URL(this.config.apiUrl).origin;
    } catch {
      return "the configured URL";
    }
  }

  async get(path: string, query: Query = {}): Promise<Record<string, unknown>> {
    const { apiKey, apiUrl } = this.ready();
    this.reserve(1);
    const url = `${apiUrl.replace(/\/+$/, "")}${path}${queryString(query)}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${apiKey}`, "user-agent": `stubsmith-mcp/${VERSION}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new UserError(msg.unreachable(this.origin()));
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* handled below */
    }
    if (res.status === 401) throw new UserError(msg.WRONG_KEY);
    const serverError = isObj(body) && typeof body.error === "string" ? body.error : null;
    if (res.status === 404 && serverError === null) throw new UserError(msg.apiNotFound(this.origin()));
    if (!res.ok) throw new UserError(`Stubsmith API error (HTTP ${res.status})${serverError ? `: ${serverError}` : ""}.`);
    if (!isObj(body)) throw new UserError("The Stubsmith API returned an unexpected response (not a JSON object).");
    return body;
  }

  async bundle({ endpoints, samples }: BundleOptions): Promise<PullBundleResult> {
    const { apiKey, apiUrl } = this.ready();
    this.reserve(Math.max(1, endpoints?.length ?? 0));
    try {
      return await pullBundle({
        apiKey,
        apiUrl,
        ...(endpoints && endpoints.length > 0 ? { endpoints } : {}),
        ...(samples !== undefined ? { samples } : {}),
      });
    } catch (err) {
      throw pullError(err, this);
    }
  }
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
