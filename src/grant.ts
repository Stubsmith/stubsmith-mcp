/**
 * The hosted server's backend: the Stubsmith internal listener, authorised by
 * the service secret and the id of the introspected access token. The access
 * token itself never reaches this file.
 */
import type { PullBundleResult } from "stubsmith";
import { VERSION } from "./_version.js";
import { isObj, queryString, UserError, type Backend, type BundleOptions, type Query } from "./api.js";
import { pullParts } from "./bundle.js";
import * as msg from "./messages.js";
import type { Throttle } from "./throttle.js";

const TIMEOUT_MS = 30_000;

/**
 * Most bytes read from the internal listener for one HTTP request, every read
 * of every tool call in it together: the server runs with little memory, and
 * anything over the 1 MB inline limit is answered with a summary anyway.
 */
export const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_MIB = RESPONSE_MAX_BYTES / (1024 * 1024);

/** The body as text, or null once it passes `max` bytes; the rest is not read. */
export async function readCapped(res: Response, max: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of res.body ?? []) {
    total += chunk.byteLength;
    if (total > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface GrantOptions {
  apiUrl: string;
  serviceSecret: string;
  tokenId: string;
  throttle: Throttle;
}

interface Answer {
  status: number;
  body: unknown;
}

/** One per HTTP request, so the read budget below is per request. */
export class GrantBackend implements Backend {
  private left = RESPONSE_MAX_BYTES;

  constructor(private readonly opts: GrantOptions) {}

  private reserve(n: number): void {
    const wait = this.opts.throttle.take(n);
    if (wait !== null) throw new UserError(msg.throttled(wait));
  }

  private async request(path: string, query: Query, tooLarge: string): Promise<Answer> {
    const url = `${this.opts.apiUrl.replace(/\/+$/, "")}/internal/mcp${path}${queryString(query)}`;
    let status: number;
    let text: string | null;
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "x-service-secret": this.opts.serviceSecret,
          "x-mcp-token-id": this.opts.tokenId,
          "user-agent": `stubsmith-mcp/${VERSION}`,
        },
        // A redirect would carry the secret elsewhere.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      text = await readCapped(res, this.left);
    } catch {
      throw new UserError(msg.HOSTED_UNREACHABLE);
    }
    if (status === 401) throw new UserError(msg.RECONNECT);
    if (text === null) throw new UserError(tooLarge);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* the caller sees a non-object */
    }
    this.left -= Buffer.byteLength(text, "utf8");
    return { status, body };
  }

  async get(path: string, query: Query = {}): Promise<Record<string, unknown>> {
    this.reserve(1);
    const { status, body } = await this.request(path, query, `Stubsmith response exceeded ${MAX_MIB} MiB.`);
    const serverError = isObj(body) && typeof body.error === "string" ? body.error : null;
    if (status === 404 && serverError === null) throw new UserError(msg.HOSTED_UNREACHABLE);
    if (status < 200 || status >= 300) {
      throw new UserError(`Stubsmith API error (HTTP ${status})${serverError ? `: ${serverError}` : ""}.`);
    }
    if (!isObj(body)) throw new UserError("The Stubsmith API returned an unexpected response (not a JSON object).");
    return body;
  }

  async bundle(opts: BundleOptions): Promise<PullBundleResult> {
    this.reserve(Math.max(1, opts.endpoints?.length ?? 0));
    return pullParts(async (query) => {
      const tooLarge = `Bundle response exceeded ${MAX_MIB} MiB; narrow with endpoints.`;
      const { status, body } = await this.request("/v1/replay/bundle", query, tooLarge);
      if (status === 404) throw new UserError(msg.HOSTED_UNREACHABLE);
      if (status < 200 || status >= 300) throw new UserError(`Stubsmith API error (HTTP ${status}).`);
      if (!isObj(body)) throw new UserError("Could not fetch the replay bundle. Retry, or narrow it with endpoints.");
      return body;
    }, opts);
  }
}
