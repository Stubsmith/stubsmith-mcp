/**
 * Configuration from the environment. Names and defaults follow the Stubsmith
 * SDKs: the project key in STUBSMITH_API_KEY, the API in STUBSMITH_API_URL,
 * then STUBSMITH_BACKEND_URL, then the hosted service.
 */

export const DEFAULT_API_URL = "https://app.stubsmith.dev/api";

export interface Config {
  /** Empty when unset; every tool then answers with MISSING_KEY. */
  apiKey: string;
  apiUrl: string;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    apiKey: (env.STUBSMITH_API_KEY ?? "").trim(),
    apiUrl: env.STUBSMITH_API_URL || env.STUBSMITH_BACKEND_URL || DEFAULT_API_URL,
  };
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The key goes over https only; plain http is allowed for an API on this
 * machine, as in the SDKs. Returns an error line, or null when the URL is fine.
 * The line names only scheme and host, so nothing else in the URL is echoed.
 */
export function checkApiUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "STUBSMITH_API_URL is not a valid URL. Unset it to use the hosted service.";
  }
  if (u.protocol === "https:" && u.hostname !== "") return null;
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)) return null;
  const shown = u.hostname ? `${u.protocol}//${u.hostname}` : u.protocol;
  return `Refusing to send the API key to ${shown}: only https is allowed, or plain http to localhost.`;
}
