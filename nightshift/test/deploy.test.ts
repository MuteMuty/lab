import { test } from "node:test";
import assert from "node:assert/strict";
import { deploy } from "../bin/deploy.ts";
import type { Runner } from "../bin/lib.ts";

const PREV = "11111111-1111-1111-1111-111111111111";
const NEXT = "22222222-2222-2222-2222-222222222222";

function fakeRunner({ buildFails = false } = {}) {
  const calls: string[] = [];
  const runner: Runner = (cmd, args = []) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (line.includes("deployments list")) {
      return { code: 0, stdout: JSON.stringify([
        { created_on: "2026-11-10T10:00:00Z", versions: [{ version_id: "00000000-0000-0000-0000-000000000000" }] },
        { created_on: "2026-11-11T09:00:00Z", versions: [{ version_id: PREV }] },
      ]), stderr: "" };
    }
    if (line.includes("npm run build")) return { code: buildFails ? 1 : 0, stdout: "", stderr: buildFails ? "boom" : "" };
    if (line.includes("wrangler deploy")) return { code: 0, stdout: `Uploaded afterstep\nCurrent Version ID: ${NEXT}\n`, stderr: "" };
    if (line.includes("wrangler rollback")) return { code: 0, stdout: "rolled back", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}
const env = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
const contract = { url: "https://x", commands: { build: "npm run build", deploy: "npx wrangler deploy" }, smoke: ["/"] };
const base = { contract, dir: "/lab/afterstep", env, routes: [], worker: "afterstep", stateFile: "/tmp/claude-501/ns-test-state.json", sleep: async () => {} };

test("happy path deploys and parses the version", async () => {
  const { runner, calls } = fakeRunner();
  const r = await deploy("afterstep", { ...base, runner, smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, true);
  assert.equal(r.versionId, NEXT);
  assert.equal(r.previousVersionId, PREV);
  assert.equal(r.rolledBack, false);
  assert.ok(!calls.some((c) => c.includes("rollback")));
});

test("failing smoke test rolls back to the previous version", async () => {
  const { runner, calls } = fakeRunner();
  let smokes = 0;
  // healthy before the deploy, broken after it
  const r = await deploy("afterstep", { ...base, runner, smokeFn: async () => { smokes++; return smokes === 1 ? { ok: true, results: [] } : { ok: false, results: [{ path: "/", status: 500, via: "local" }] }; } });
  assert.equal(r.ok, false);
  assert.equal(r.rolledBack, true);
  assert.equal(smokes, 7);
  assert.ok(calls.some((c) => c.includes(`wrangler rollback ${PREV}`)));
});

test("build failure never deploys", async () => {
  const { runner, calls } = fakeRunner({ buildFails: true });
  const r = await deploy("afterstep", { ...base, runner, smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, false);
  assert.equal(r.step, "build");
  assert.ok(!calls.some((c) => /wrangler deploy($|\s)/.test(c)));
});

test("dry run builds but never deploys", async () => {
  const { runner, calls } = fakeRunner();
  const r = await deploy("afterstep", { ...base, runner, dryRun: true, smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
  assert.ok(calls.some((c) => c.includes("npm run build")));
  assert.ok(!calls.some((c) => /wrangler deploy($|\s)/.test(c)));
});

test("missing scoped token refuses to deploy", async () => {
  const { runner, calls } = fakeRunner();
  const r = await deploy("afterstep", { ...base, env: {}, runner, smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /token/);
  assert.equal(calls.length, 0);
});

test("no rollback when the site was already down before the deploy", async () => {
  const { runner, calls } = fakeRunner();
  const r = await deploy("afterstep", { ...base, runner, smokeFn: async () => ({ ok: false, results: [{ path: "/", status: 0, via: "local" }] }) });
  assert.equal(r.ok, false);
  assert.equal(r.rolledBack, false);
  assert.equal(r.wasHealthy, false);
  assert.ok(!calls.some((c) => c.includes("wrangler rollback")));
});

import { restore } from "../bin/deploy.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const stateFile = () => join(mkdtempSync(join(tmpdir(), "ns-state-")), "state.json");

test("refuses a route outside the project's own subdomain", async () => {
  const { runner, calls } = fakeRunner();
  const r = await deploy("afterstep", { ...base, runner, worker: "afterstep", routes: [{ pattern: "brightloopapps.com/afterstep/*" }], smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /route/);
  assert.ok(!calls.some((c) => /wrangler deploy($|\s)/.test(c)));
});

test("the project's own subdomain as a custom domain is fine", async () => {
  const { runner } = fakeRunner();
  const r = await deploy("afterstep", { ...base, runner, worker: "afterstep", routes: [{ pattern: "afterstep.brightloopapps.com", custom_domain: true }], stateFile: stateFile(), smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, true);
});

test("a good deploy records the last good version", async () => {
  const { runner } = fakeRunner();
  const sf = stateFile();
  await deploy("afterstep", { ...base, runner, stateFile: sf, smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(JSON.parse(readFileSync(sf, "utf8")).afterstep.versionId, NEXT);
});

test("restore rolls back to the last good version when the site is broken", async () => {
  const { runner, calls } = fakeRunner();
  const sf = stateFile();
  writeFileSync(sf, JSON.stringify({ afterstep: { versionId: PREV, at: "2026-11-11T01:00:00Z" } }));
  let n = 0;
  const r = await restore("afterstep", { ...base, runner, stateFile: sf, smokeFn: async () => ({ ok: ++n > 1, results: [] }) });
  assert.equal(r.ok, true);
  assert.equal(r.action, "rolled back");
  assert.ok(calls.some((c) => c.includes(`wrangler rollback ${PREV}`)));
});

test("restore does nothing when the site is healthy", async () => {
  const { runner, calls } = fakeRunner();
  const r = await restore("afterstep", { ...base, runner, stateFile: stateFile(), smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.action, "none");
  assert.equal(calls.length, 0);
});

test("restore without a known good version asks for Erik", async () => {
  const { runner } = fakeRunner();
  const r = await restore("afterstep", { ...base, runner, stateFile: stateFile(), smokeFn: async () => ({ ok: false, results: [] }) });
  assert.equal(r.ok, false);
  assert.equal(r.needsErik, true);
});

test("a project may declare a subdomain different from its worker name", async () => {
  const { runner } = fakeRunner();
  const r = await deploy("hub", { ...base, runner, worker: "lab-hub", subdomain: "lab", routes: [{ pattern: "lab.brightloopapps.com" }], smokeFn: async () => ({ ok: true, results: [] }) });
  assert.equal(r.ok, true);
});

test("reports the URLs wrangler printed, so a workers.dev preview can be found", async () => {
  const { runner: inner } = fakeRunner();
  const runner: Runner = (cmd, args = [], opts) => {
    const r = inner(cmd, args, opts);
    if ([cmd, ...args].join(" ").includes("wrangler deploy")) {
      return { ...r, stdout: `Uploaded preview\nDeployed preview triggers\n  https://preview.example-sub.workers.dev\nCurrent Version ID: ${NEXT}\n` };
    }
    return r;
  };
  const r = await deploy("preview", { ...base, runner, smokeFn: async () => ({ ok: false, results: [] }) });
  assert.deepEqual(r.urls, ["https://preview.example-sub.workers.dev"]);
});

// --- required response headers (lab#177)
import { smokeUrls } from "../bin/smoke.ts";
/** The real smoke test with a fake fetch: `headers(n)` is what the live site sends on the nth smoke test. */
const headerSmoke = (headers: (n: number) => Record<string, string>) => {
  let n = 0;
  return async () => {
    const h = new Headers(headers(++n));
    return smokeUrls("https://x.example.com", [{ path: "/", headers: ["content-security-policy"] }], { fetchFn: async () => ({ status: 200, headers: h, json: async () => ({}) }) });
  };
};
const CSP = { "content-security-policy": "default-src 'self'" };

test("a deploy that loses a required header rolls back", async () => {
  const { runner, calls } = fakeRunner();
  const r = await deploy("afterstep", { ...base, runner, smokeFn: headerSmoke((n) => (n === 1 ? CSP : {})) });
  assert.deepEqual([r.ok, r.step, r.wasHealthy, r.rolledBack], [false, "smoke", true, true]);
  assert.deepEqual(r.smoke?.results[0]?.missing, ["content-security-policy"]);
  assert.ok(calls.some((c) => c.includes(`wrangler rollback ${PREV}`)));
});

test("the deploy that first adds a required header can still roll back: the old site was up", async () => {
  const added = fakeRunner();
  const ok = await deploy("afterstep", { ...base, runner: added.runner, smokeFn: headerSmoke((n) => (n === 1 ? {} : CSP)) });
  assert.deepEqual([ok.ok, ok.wasHealthy], [true, true]);
  const { runner } = fakeRunner();
  const failed = await deploy("afterstep", { ...base, runner, smokeFn: headerSmoke(() => ({})) });
  assert.deepEqual([failed.ok, failed.rolledBack], [false, true]);
});

test("restore never rolls back a site that is up but misses a header: it reports it", async () => {
  const { runner, calls } = fakeRunner();
  const sf = stateFile();
  writeFileSync(sf, JSON.stringify({ afterstep: { versionId: PREV, at: "2026-11-11T01:00:00Z" } }));
  const r = await restore("afterstep", { ...base, runner, stateFile: sf, smokeFn: headerSmoke(() => ({})) });
  assert.deepEqual([r.ok, r.action], [false, "none"]);
  assert.match(r.error ?? "", /up.*\/ \(content-security-policy\)/);
  assert.equal(calls.length, 0);
});

test("restore that brings a site back up without a required header says so, but doesn't need Erik", async () => {
  const { runner } = fakeRunner();
  const sf = stateFile();
  writeFileSync(sf, JSON.stringify({ afterstep: { versionId: PREV, at: "2026-11-11T01:00:00Z" } }));
  let n = 0;
  const r = await restore("afterstep", { ...base, runner, stateFile: sf, smokeFn: async () => (++n === 1 ? { ok: false, results: [] } : { ok: false, up: true, results: [] }) });
  assert.deepEqual([r.ok, r.action, r.needsErik], [false, "rolled back", false]);
});
