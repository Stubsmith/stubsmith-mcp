/**
 * The SDK's pullBundle without its transport. The SDK can only send a project
 * key as a bearer token, so the hosted server fetches the parts itself; the
 * targets, the samples rules and the merge must stay those of `stubsmith pull`
 * (stubsmith 0.2.2), so both transports return the same bundle.
 */
import type { PullBundleResult } from "stubsmith";
import { isObj, UserError, type BundleOptions, type Query } from "./api.js";

type Row = Record<string, unknown>;

/** Fetches GET /v1/replay/bundle once and answers its parsed body. */
export type FetchPart = (query: Query) => Promise<Row>;

function rows(v: unknown): Row[] {
  return Array.isArray(v) ? v.filter(isObj) : [];
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function parseEndpoint(raw: string): { method: string; path: string } {
  const i = raw.indexOf(" ");
  const method = i < 0 ? "" : raw.slice(0, i).trim();
  const path = i < 0 ? "" : raw.slice(i + 1).trim();
  if (!method || !path) {
    throw new UserError(`endpoint must be "METHOD /path" (e.g. "GET /api/orders"), got: ${JSON.stringify(raw)}`);
  }
  return { method: method.toUpperCase(), path };
}

function normaliseSamples(samples: number | string, endpointGiven: boolean): string {
  const raw = String(samples).trim().toLowerCase();
  if (raw !== "all" && !/^\d+$/.test(raw)) {
    throw new UserError(`samples must be a positive integer or 'all', got: ${JSON.stringify(samples)}`);
  }
  if (raw !== "all" && Number(raw) < 1) throw new UserError(`samples must be at least 1, got: ${JSON.stringify(samples)}`);
  if ((raw === "all" || Number(raw) > 1) && !endpointGiven) {
    throw new UserError(
      'samples greater than 1 requires an endpoint. Fetching every recording for a whole project is not supported; scope it, e.g. endpoints: ["GET /api/orders"].',
    );
  }
  return raw;
}

function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const pa = a.codePointAt(i) as number;
    const pb = b.codePointAt(j) as number;
    if (pa !== pb) return pa < pb ? -1 : 1;
    i += pa > 0xffff ? 2 : 1;
    j += pb > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

function cursorValue(v: unknown): bigint | null {
  if (v === undefined || v === null || v === "" || v === 0 || v === false) return 0n;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^\s*[+-]?\d+(?:_\d+)*\s*$/.test(v)) return BigInt(v.trim().replace(/_/g, ""));
  return null;
}

function mergeBundles(parts: Row[]): Row {
  if (parts.length === 1) return parts[0] as Row;
  const merged = new Map<string, Row & { stubs: Row[] }>();
  const seen = new Map<string, Set<string>>();
  const truncated = new Map<string, unknown>();
  let cursor = 0n;
  for (const part of parts) {
    const c = cursorValue(part.cursor);
    if (c !== null && c > cursor) cursor = c;
    if (isObj(part.truncated)) {
      for (const [k, v] of Object.entries(part.truncated)) if (!truncated.has(k)) truncated.set(k, v);
    }
    for (const ep of rows(part.endpoints)) {
      const key = JSON.stringify([str(ep.domain), str(ep.method).toUpperCase(), str(ep.path_template)]);
      let m = merged.get(key);
      if (!m) {
        m = { ...ep, stubs: [] };
        merged.set(key, m);
        seen.set(key, new Set());
      }
      const fps = seen.get(key) as Set<string>;
      for (const stub of rows(ep.stubs)) {
        const fp = str(stub.fingerprint);
        if (fps.has(fp)) continue;
        fps.add(fp);
        m.stubs.push(stub);
      }
    }
  }
  const out: Row = {
    ok: true,
    version: parts[0]?.version ?? 1,
    cursor: cursor.toString(),
    generated_at: parts[parts.length - 1]?.generated_at ?? null,
    endpoints: [...merged.values()],
  };
  for (let i = parts.length - 1; i >= 0; i--) {
    const ps = parts[i]?.project_settings;
    if (isObj(ps) && typeof ps.group_ids_in_paths === "boolean") {
      out.project_settings = ps;
      break;
    }
  }
  if (truncated.size > 0) out.truncated = Object.fromEntries(truncated);
  return out;
}

function statusKey(v: Row): number {
  return typeof v.status === "number" ? v.status : 0;
}

function sortBundle(data: Row): Row {
  const endpoints = rows(data.endpoints).sort(
    (a, b) =>
      compareCodePoints(str(a.domain), str(b.domain)) ||
      compareCodePoints(str(a.method), str(b.method)) ||
      compareCodePoints(str(a.path_template), str(b.path_template)),
  );
  return {
    ...data,
    endpoints: endpoints.map((ep) => ({
      ...ep,
      stubs: rows(ep.stubs)
        .sort((a, b) => compareCodePoints(str(a.fingerprint), str(b.fingerprint)))
        .map((stub) => ({ ...stub, variants: rows(stub.variants).sort((a, b) => statusKey(a) - statusKey(b)) })),
    })),
  };
}

function summarizeBundle(data: Row): PullBundleResult["summary"] {
  const eps = rows(data.endpoints);
  const summary: PullBundleResult["summary"] = { endpoints: eps.length, stubs: 0, variants: 0, degraded: [], bodyCapped: 0 };
  for (const ep of eps) {
    for (const stub of rows(ep.stubs)) {
      summary.stubs++;
      if (stub.degraded) {
        summary.degraded.push({
          domain: str(ep.domain),
          method: str(ep.method),
          pathTemplate: str(ep.path_template),
          fingerprint: str(stub.fingerprint),
        });
      }
      for (const v of rows(stub.variants)) {
        summary.variants++;
        if (v.body_capped) summary.bodyCapped++;
      }
    }
  }
  return summary;
}

/** One request per endpoint, or one unfiltered request, merged and sorted. */
export async function pullParts(fetchPart: FetchPart, { endpoints, samples }: BundleOptions): Promise<PullBundleResult> {
  const targets: Query[] = (endpoints ?? []).map(parseEndpoint);
  const wanted = samples === undefined ? undefined : normaliseSamples(samples, targets.length > 0);
  if (targets.length === 0) targets.push({});
  const parts: Row[] = [];
  for (const target of targets) {
    const part = await fetchPart({ ...target, samples: wanted });
    if (!Array.isArray(part.endpoints)) throw new UserError("Could not fetch the replay bundle. Retry, or narrow it with endpoints.");
    parts.push(part);
  }
  const bundle = sortBundle(mergeBundles(parts));
  return { bundle: bundle as unknown as PullBundleResult["bundle"], summary: summarizeBundle(bundle) };
}
