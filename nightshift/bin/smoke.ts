#!/usr/bin/env node
// Smoke test: every path in a project's lab.json "smoke" list must return 200. An entry can also name
// response headers that must be there: { "path": "/", "headers": ["content-security-policy"] } (lab#177).
// If this Mac can't resolve the host (e.g. a cached "no such host" right after a
// new subdomain goes live), it asks Cloudflare's DNS-over-HTTPS resolver for the
// address and retries with curl --resolve, so a real outage isn't confused with
// a stale local cache. HTTP errors (4xx/5xx) are never retried this way.
// CLI: smoke.ts <project> [baseUrl]
import { pathToFileURL } from "node:url";
import { run, findProject, loadContract, type RunResult, type SmokePath } from "./lib.ts";

/** `missing`: required headers the response didn't have. */
export type SmokeResult = { path: string; status: number; via: "local" | "doh"; missing?: string[] };
/** `up`: the test failed only on missing headers; every path answered 200. */
export type SmokeReport = { ok: boolean; up?: true; results: SmokeResult[]; error?: string };
export type SmokeOptions = {
  fetchFn?: (url: string, init?: RequestInit) => Promise<Pick<Response, "status" | "json" | "headers">>;
  curl?: (args: string[]) => RunResult;
};

async function dohLookup(host: string, fetchFn: NonNullable<SmokeOptions["fetchFn"]>): Promise<string | null> {
  try {
    const r = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, {
      headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(10000),
    });
    const d = (await r.json()) as { Answer?: { type: number; data: string }[] };
    return (d.Answer ?? []).find((a) => a.type === 1)?.data ?? null;
  } catch {
    return null;
  }
}

/** Header names in curl's `%{header_json}` output; none if it can't be read. */
function curlHeaders(json: string): string[] {
  try { return Object.keys(JSON.parse(json)); } catch { return []; }
}

export async function smokeUrls(
  root: string, paths: SmokePath[], { fetchFn = fetch, curl = (args) => run("curl", args) }: SmokeOptions = {},
): Promise<SmokeReport> {
  const base = root.replace(/\/$/, "");
  const host = new URL(base).hostname;
  let ip: string | undefined;
  const results: SmokeResult[] = [];
  for (const entry of paths) {
    const { path, headers: required = [] } = typeof entry === "string" ? { path: entry } : entry;
    let status = 0, via: SmokeResult["via"] = "local", sent: string[] = [];
    try {
      const res = await fetchFn(base + path, { redirect: "follow", signal: AbortSignal.timeout(15000) });
      status = res.status;
      if (required.length) sent = [...res.headers.keys()];
    } catch {
      status = 0;
    }
    if (status === 0) {
      ip ??= (await dohLookup(host, fetchFn)) ?? "";
      if (ip) {
        const format = required.length ? "%{http_code}\\n%{header_json}" : "%{http_code}";
        const r = curl(["-s", "-o", "/dev/null", "-w", format, "-L", "--max-time", "15", "--resolve", `${host}:443:${ip}`, base + path]);
        const [first = "", ...rest] = r.stdout.trim().split("\n");
        const code = Number(first);
        if (code) { status = code; via = "doh"; sent = curlHeaders(rest.join("\n")); }
      }
    }
    const names = new Set(sent.map((h) => h.toLowerCase()));
    const missing = status === 200 ? required.filter((h) => !names.has(h.toLowerCase())) : [];
    results.push({ path, status, via, ...(missing.length ? { missing } : {}) });
  }
  const up = results.every((r) => r.status === 200);
  const ok = up && !results.some((r) => r.missing);
  return { ok, ...(up && !ok ? { up } : {}), results };
}

export async function smoke(projectName: string, base?: string, opts?: SmokeOptions): Promise<SmokeReport> {
  const contract = loadContract(findProject(projectName));
  if (!contract) return { ok: false, results: [], error: "no lab.json" };
  return smokeUrls(base ?? contract.url, contract.smoke ?? ["/"], opts);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const r = await smoke(process.argv[2], process.argv[3]);
  console.log(JSON.stringify(r));
  process.exitCode = r.ok ? 0 : 1;
}
