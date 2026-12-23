import { test } from "node:test";
import assert from "node:assert/strict";
import { smokeUrls, type SmokeOptions } from "../bin/smoke.ts";

type FakeFetch = (url: string) => Promise<{ status: number; json?: () => Promise<unknown> }>;
// The fakes answer only what smoke reads: a status, and JSON for the DNS lookup.
const asFetch = (f: FakeFetch) => f as NonNullable<SmokeOptions["fetchFn"]>;

test("a local DNS failure falls back to Cloudflare's resolver", async () => {
  const fetchFn = asFetch(async (url) => {
    if (String(url).startsWith("https://cloudflare-dns.com/")) return { status: 200, json: async () => ({ Answer: [{ type: 1, data: "104.21.43.119" }] }) };
    throw new TypeError("fetch failed: getaddrinfo ENOTFOUND");
  });
  const curl = (args: string[]) => ({ code: 0, stdout: args.includes("--resolve") ? "200" : "000", stderr: "" });
  const r = await smokeUrls("https://lab.example.com", ["/", "/data/projects.json"], { fetchFn, curl });
  assert.equal(r.ok, true);
  assert.deepEqual(r.results.map((x) => x.status), [200, 200]);
  assert.ok(r.results.every((x) => x.via === "doh"));
});

test("a real 500 is not papered over", async () => {
  const fetchFn = asFetch(async () => ({ status: 500 }));
  const r = await smokeUrls("https://lab.example.com", ["/"], { fetchFn, curl: () => { throw new Error("no fallback for http errors"); } });
  assert.equal(r.ok, false);
  assert.equal(r.results[0].status, 500);
});

test("unresolvable everywhere stays a failure", async () => {
  const fetchFn = asFetch(async (url) => {
    if (String(url).startsWith("https://cloudflare-dns.com/")) return { status: 200, json: async () => ({ Status: 3 }) };
    throw new TypeError("fetch failed");
  });
  const r = await smokeUrls("https://nope.example.com", ["/"], { fetchFn, curl: () => ({ code: 0, stdout: "000", stderr: "" }) });
  assert.equal(r.ok, false);
  assert.equal(r.results[0].status, 0);
});

// --- required response headers (lab#177)
const CSP = { path: "/", headers: ["Content-Security-Policy"] };
const answers = (headers: Record<string, string>, status = 200) =>
  (async () => ({ status, headers: new Headers(headers) })) as unknown as NonNullable<SmokeOptions["fetchFn"]>;
const noCurl = () => { throw new Error("no fallback when fetch answers"); };

test("a required header that is there passes, whatever its case", async () => {
  const r = await smokeUrls("https://x.example.com", [CSP, "/other"], { fetchFn: answers({ "content-security-policy": "default-src 'self'" }), curl: noCurl });
  assert.deepEqual(r, { ok: true, results: [{ path: "/", status: 200, via: "local" }, { path: "/other", status: 200, via: "local" }] });
});

test("a missing required header fails the smoke test, but the site still counts as up", async () => {
  const r = await smokeUrls("https://x.example.com", [{ path: "/", headers: ["content-security-policy", "x-frame-options"] }, "/other"], { fetchFn: answers({ "x-frame-options": "DENY" }), curl: noCurl });
  assert.equal(r.ok, false);
  assert.equal(r.up, true);
  assert.deepEqual(r.results, [{ path: "/", status: 200, via: "local", missing: ["content-security-policy"] }, { path: "/other", status: 200, via: "local" }]);
});

test("a path that doesn't answer 200 isn't up, and its headers aren't reported", async () => {
  const r = await smokeUrls("https://x.example.com", [CSP], { fetchFn: answers({}, 500), curl: noCurl });
  assert.deepEqual(r, { ok: false, results: [{ path: "/", status: 500, via: "local" }] });
});

test("a header name that can't exist counts as missing instead of throwing after a deploy", async () => {
  const r = await smokeUrls("https://x.example.com", [{ path: "/", headers: ["not a header"] }], { fetchFn: answers({}), curl: noCurl });
  assert.deepEqual(r.results[0]!.missing, ["not a header"]);
});

test("required headers are also read when curl has to answer", async () => {
  const fetchFn = asFetch(async (url) => {
    if (String(url).startsWith("https://cloudflare-dns.com/")) return { status: 200, json: async () => ({ Answer: [{ type: 1, data: "104.21.43.119" }] }) };
    throw new TypeError("fetch failed");
  });
  const via = (json: string) => (args: string[]) => ({ code: 0, stdout: args.some((a) => a.includes("%{header_json}")) ? `200\n${json}` : "200", stderr: "" });
  const good = await smokeUrls("https://x.example.com", [CSP, "/other"], { fetchFn, curl: via('{"content-security-policy":["default-src"],\n"date":["x"]}') });
  assert.deepEqual(good, { ok: true, results: [{ path: "/", status: 200, via: "doh" }, { path: "/other", status: 200, via: "doh" }] });
  const bad = await smokeUrls("https://x.example.com", [CSP], { fetchFn, curl: via("{}") });
  assert.deepEqual([bad.ok, bad.up, bad.results[0]!.missing], [false, true, ["Content-Security-Policy"]]);
});
