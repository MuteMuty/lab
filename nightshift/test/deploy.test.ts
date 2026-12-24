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
  const r = await restore("afterstep", { ...base, runner, stateFile: sf, smokeFn: async () => (++n === 1 ? { ok: false, results: [] } : { ok: false, up: true, results: [{ path: "/", status: 200, via: "local", missing: ["content-security-policy"] }] }) });
  assert.deepEqual([r.ok, r.action, r.needsErik], [false, "rolled back", false]);
  assert.match(r.error ?? "", /up.*\/ \(content-security-policy\)/);
});

// --- a project's own post-deploy check (lab#139)
import { run, type RunOptions } from "../bin/lib.ts";
const CHECK = "node scripts/check-headers.ts {url}";
const checked = { ...contract, url: "https://x.example.com/", commands: { ...contract.commands, postdeploy: CHECK } };
/** Like fakeRunner, with the post-deploy check exiting with `codes` in turn (the last one repeats). */
function checkRunner(...codes: number[]) {
  const { runner: inner, calls } = fakeRunner();
  const checks: { line: string; opts: RunOptions }[] = [];
  const runner: Runner = (cmd, args = [], opts = {}) => {
    const line = [cmd, ...args].join(" ");
    if (!line.includes("check-headers")) return inner(cmd, args, opts);
    calls.push(line);
    checks.push({ line, opts });
    const code = codes[Math.min(checks.length, codes.length) - 1]!;
    return { code, stdout: code ? "headers: 1 problem(s)" : "headers: OK", stderr: code ? "FAIL /: Cache-Control is null\n" : "" };
  };
  return { runner, calls, checks };
}
const healthy = async () => ({ ok: true, results: [] });

test("the post-deploy check runs once after the deploy, with the live URL and without the Cloudflare key", async () => {
  const { runner, calls, checks } = checkRunner(0);
  const sf = stateFile();
  const r = await deploy("afterstep", { ...base, contract: checked, runner, stateFile: sf, smokeFn: healthy });
  assert.deepEqual([r.ok, r.rolledBack, r.check?.ok], [true, false, true]);
  assert.equal(checks.length, 1);
  assert.equal(checks[0]!.line, "sh -c node scripts/check-headers.ts https://x.example.com");
  assert.ok(calls.findIndex((c) => c.includes("check-headers")) > calls.findIndex((c) => c.includes("wrangler deploy")));
  assert.equal(checks[0]!.opts.cwd, "/lab/afterstep");
  const given = checks[0]!.opts.env!;
  assert.ok("CLOUDFLARE_API_TOKEN" in given && given.CLOUDFLARE_API_TOKEN === undefined, "the key is taken out");
  assert.ok(checks[0]!.opts.timeout! > 0, "a check that hangs can't hold up the rollback");
  assert.equal(JSON.parse(readFileSync(sf, "utf8")).afterstep.versionId, NEXT);
});

/** A fake sleep that records how long the deploy waited. */
function sleeper() {
  const waits: number[] = [];
  return { waits, total: () => waits.reduce((a, b) => a + b, 0), sleep: async (ms: number) => { waits.push(ms); } };
}

test("a post-deploy check that keeps failing through the settle window rolls back like a failed smoke test", async () => {
  const { runner, calls, checks } = checkRunner(1);
  const sf = stateFile();
  const { sleep, total } = sleeper();
  const r = await deploy("afterstep", { ...base, contract: checked, runner, stateFile: sf, sleep, smokeFn: healthy });
  assert.deepEqual([r.ok, r.step, r.rolledBack, r.check?.ok], [false, "smoke", true, false]);
  assert.match(r.check?.output ?? "", /FAIL \/: Cache-Control/);
  assert.match(r.error ?? "", /post-deploy check/);
  assert.equal(checks.length, 10);
  assert.equal(r.check?.tries, 10);
  assert.ok(total() >= 150_000 && total() <= 240_000, `the default window waits about 3 minutes, not ${total()} ms`);
  assert.ok(calls.some((c) => c.includes(`wrangler rollback ${PREV}`)));
  assert.equal(JSON.parse(readFileSync(sf, "utf8")).afterstep.versionId, PREV, "the bad version is never remembered as good");
});

test("a post-deploy check that passes on a later try (the new version still spreading) is fine", async () => {
  const { runner, calls, checks } = checkRunner(1, 1, 0);
  let smokes = 0;
  const r = await deploy("afterstep", { ...base, contract: checked, runner, stateFile: stateFile(), smokeFn: async () => (smokes++, { ok: true, results: [] }) });
  assert.deepEqual([r.ok, r.rolledBack, r.check?.ok, r.check?.tries, r.error, checks.length], [true, false, true, 3, undefined, 3]);
  assert.equal(smokes, 4, "the smoke test still runs before each retry of the check");
  assert.ok(!calls.some((c) => c.includes("rollback")));
});

test("a smoke test that fails during the settle window still rolls back", async () => {
  const { runner, calls, checks } = checkRunner(1);
  let n = 0;
  // healthy before the deploy and right after it, then broken
  const r = await deploy("afterstep", { ...base, contract: checked, runner, stateFile: stateFile(), smokeFn: async () => ({ ok: ++n <= 3, results: [] }) });
  assert.deepEqual([r.ok, r.step, r.rolledBack, r.smoke?.ok, r.error], [false, "smoke", true, false, undefined]);
  assert.equal(checks.length, 2);
  assert.ok(calls.some((c) => c.includes(`wrangler rollback ${PREV}`)));
});

test("a project may set its own settle window, capped at 300 seconds", async () => {
  const run = async (seconds: number) => {
    const { runner } = checkRunner(1);
    const { sleep, total } = sleeper();
    const contract = { ...checked, commands: { ...checked.commands, postdeploySettleSeconds: seconds } };
    const r = await deploy("afterstep", { ...base, contract, runner, stateFile: stateFile(), sleep, smokeFn: healthy });
    return [r.rolledBack, r.check?.tries, total()];
  };
  assert.deepEqual(await run(60), [true, 4, 60_000]);
  assert.deepEqual(await run(0), [true, 1, 0]);
  assert.deepEqual(await run(3600), [true, 16, 300_000]);
});

test("the post-deploy check waits for a passing smoke test, and a dry run skips it", async () => {
  const down = checkRunner(0);
  let n = 0;
  const r = await deploy("afterstep", { ...base, contract: checked, runner: down.runner, smokeFn: async () => ({ ok: ++n === 1, results: [] }) });
  assert.deepEqual([r.ok, r.rolledBack, down.checks.length], [false, true, 0]);
  const dry = checkRunner(0);
  await deploy("afterstep", { ...base, contract: checked, runner: dry.runner, dryRun: true, smokeFn: healthy });
  assert.equal(dry.checks.length, 0);
});

test("without a post-deploy check, nothing extra runs and the result has no check", async () => {
  const { runner, calls } = fakeRunner();
  const { sleep, waits } = sleeper();
  const r = await deploy("afterstep", { ...base, runner, sleep, smokeFn: healthy });
  assert.equal(r.ok, true);
  assert.equal("check" in r, false);
  assert.deepEqual(waits, []);
  assert.deepEqual(calls, ["npx wrangler deployments list --json", "sh -c npm run build", "sh -c npx wrangler deploy"]);
});

test("run gives up on a command at its timeout, even when a child of it still holds the output", () => {
  const t = Date.now();
  const r = run("sh", ["-c", "sleep 6; echo done"], { timeout: 300 });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /ETIMEDOUT/);
  assert.ok(Date.now() - t < 5000);
});
