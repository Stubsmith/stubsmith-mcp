/**
 * The replay snippets from docs.stubsmith.dev (snippets/replay-single.* and
 * snippets/replay-rate-limited.*), so an agent writes tests the way the docs
 * do. Static text: how_to_replay makes no API call.
 */

const PULL = `First write the bundle to disk (needs STUBSMITH_API_KEY; tests then run offline):

    npx stubsmith pull            # Node SDK
    stubsmith pull                # Python SDK (pip install stubsmith)

For a small project you can also save the output of get_replay_bundle as\n.stubsmith/bundle.json; above 1 MB that tool points back to stubsmith pull.
replay() finds the bundle without configuration: an explicit path, then
$STUBSMITH_BUNDLE, then an upward search for .stubsmith/bundle.json. A request
that matches no recording raises StubNotFound; it never reaches the network.`;

const PYTHON = `import pytest
import stubsmith

def test_charge_is_declined():
    with stubsmith.replay():
        with pytest.raises(CardDeclined):
            PaymentClient().charge(amount_cents=950_000, currency="USD")`;

const PYTHON_STATUS = (status: number) => `import pytest
import stubsmith

def test_backs_off_when_rate_limited():
    with stubsmith.replay(select=stubsmith.by_status(${status})):
        with pytest.raises(RateLimited):
            connector.sync_orders()`;

const NODE = `import { test } from "node:test";
import assert from "node:assert/strict";
import { replay } from "stubsmith";

test("charge is declined", async () => {
  const r = replay();
  try {
    await assert.rejects(
      new PaymentClient().charge({ amountCents: 950_000, currency: "USD" }),
      CardDeclined,
    );
  } finally {
    r.restore();
  }
});`;

const NODE_STATUS = (status: number) => `import { test } from "node:test";
import assert from "node:assert/strict";
import { replay, byStatus } from "stubsmith";

test("backs off when rate limited", async () => {
  const r = replay({ select: byStatus(${status}) });
  try {
    await assert.rejects(connector.syncOrders(), RateLimited);
  } finally {
    r.restore();
  }
});`;

export function howToReplay(language: "python" | "node" | undefined, status: number | undefined): string {
  const parts: string[] = [PULL];
  if (language !== "node") {
    parts.push(`Python (pytest; replay() intercepts requests and httpx):\n\n${status === undefined ? PYTHON : PYTHON_STATUS(status)}`);
  }
  if (language !== "python") {
    parts.push(`Node (replay() intercepts fetch, http and https):\n\n${status === undefined ? NODE : NODE_STATUS(status)}`);
  }
  parts.push("Full guide: https://docs.stubsmith.dev/replay/");
  return parts.join("\n\n");
}
