/**
 * Every line a user can see when something is off. One line each, saying what
 * to do. None of them may ever include the API key, an access token or the
 * service secret.
 */
import { CALLS_PER_MINUTE } from "./throttle.js";

export const MISSING_KEY =
  "STUBSMITH_API_KEY is not set. Add your Stubsmith project key to the env block of this MCP server in your agent's config, then restart the agent.";

export const WRONG_KEY =
  "Stubsmith rejected the API key (HTTP 401). Set STUBSMITH_API_KEY to a current project key from your Stubsmith project settings.";

export const RECONNECT =
  "This connection to Stubsmith expired or was revoked. Reconnect Stubsmith in your app.";

/** The hosted server's own line: it names no internal address and no setting the user cannot change. */
export const HOSTED_UNREACHABLE = "Could not reach the Stubsmith API. Try again in a moment.";

export const EMPTY_PROJECT =
  "This project has no recorded traffic yet. Install the Stubsmith SDK in your app, run it or its tests once, then try again.";

export const NO_APPROVED =
  "Nothing to replay yet: no fingerprint in this project is approved. Approve fingerprints under Review in the Stubsmith dashboard, then try again.";

export function throttled(seconds: number): string {
  return `This MCP server makes at most ${CALLS_PER_MINUTE} Stubsmith API calls per minute and that budget is used up. Try again in ${seconds} s.`;
}

export function notApproved(fingerprint: string, status: string): string {
  return `Fingerprint ${fingerprint} is ${status}, so it has no replay samples. Review it under Review in the Stubsmith dashboard; only approved fingerprints are served.`;
}

export function unreachable(origin: string): string {
  return `Could not reach the Stubsmith API at ${origin}. Check your network, or STUBSMITH_API_URL if you set it.`;
}

export function apiNotFound(origin: string): string {
  return `No Stubsmith API answered at ${origin}. Unset STUBSMITH_API_URL to use the hosted service.`;
}

export function bundleTooLarge(
  summary: { endpoints: number; stubs: number; variants: number },
  bytes: number,
): string {
  const mb = (bytes / 1_000_000).toFixed(1);
  return (
    `The replay bundle is ${mb} MB (${summary.endpoints} endpoints, ${summary.stubs} stubs, ${summary.variants} responses), too large to return here. ` +
    "Run `npx stubsmith pull` (Node) or `stubsmith pull` (Python) to write .stubsmith/bundle.json, or narrow this tool with endpoints."
  );
}

export function samplesTooLarge(bytes: number, samples: number): string {
  const mb = (bytes / 1_000_000).toFixed(1);
  return (
    `These samples are ${mb} MB at samples=${samples}, too large to return here. ` +
    "Call get_samples again with a lower samples value (1 returns the newest recording per status), or run `stubsmith pull` to write them to a file."
  );
}
