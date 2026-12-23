// deploy.ts <project> --dry-run --dir <worktree>: wrangler bundles the Worker, and nothing is ever uploaded (lab#111).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleCheck, parseCli } from "../bin/deploy.ts";
import type { Project, RunOptions, Runner } from "../bin/lib.ts";

const project: Project = { name: "sayfold", repo: "MuteMuty/sayfold", path: "sayfold", worker: "sayfold", public: true };

const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

function worktree({ lab = { name: "sayfold", url: "https://x", commands: { build: "npm run build", deploy: "npm run check && npx wrangler deploy" } } as object | null, route = "sayfold.brightloopapps.com" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ns-bundle-"));
  made.push(dir);
  if (lab) writeFileSync(join(dir, "lab.json"), JSON.stringify(lab));
  writeFileSync(join(dir, "wrangler.jsonc"), `{ "name": "sayfold", "routes": [{ "pattern": "${route}" }] }`);
  return dir;
}
function recorder(fail?: { match: string; stderr: string }) {
  const calls: { line: string; args: string[]; opts: RunOptions }[] = [];
  const runner: Runner = (cmd, args = [], opts = {}) => {
    const line = [cmd, ...args].join(" ");
    calls.push({ line, args, opts });
    if (fail && line.includes(fail.match)) return { code: 1, stdout: "", stderr: fail.stderr };
    return { code: 0, stdout: line.includes("wrangler") ? "Total Upload: 12 KiB\n--dry-run: exiting now.\n" : "", stderr: "" };
  };
  return { runner, calls };
}

test("bundle check builds and bundles in the given folder", () => {
  const dir = worktree();
  const { runner, calls } = recorder();
  const r = bundleCheck(project, dir, runner);
  assert.equal(r.ok, true, r.error ?? "");
  assert.equal(r.dryRun, true);
  assert.match(r.output ?? "", /Total Upload/);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.line, /npm run build/);
  assert.match(calls[1]!.line, /^npx wrangler deploy --dry-run --outdir /);
  assert.ok(calls.every((c) => c.opts.cwd === dir));
  // The bundle goes to a temporary folder that is gone afterwards, not into the worktree.
  const outdir = calls[1]!.args.at(-1)!;
  assert.ok(!outdir.startsWith(dir));
  assert.equal(existsSync(outdir), false);
});

test("bundle check never uploads: every wrangler call is a dry run, without the Cloudflare key", () => {
  for (const fail of [undefined, { match: "npm run build", stderr: "boom" }, { match: "wrangler", stderr: "boom" }]) {
    const { runner, calls } = recorder(fail);
    bundleCheck(project, worktree(), runner);
    for (const { line, args, opts } of calls) {
      if (/wrangler/.test(line)) assert.ok(args.includes("--dry-run"), line);
      assert.doesNotMatch(line, /rollback|deployments|npm run check && npx wrangler deploy/);
      assert.ok(opts.env && "CLOUDFLARE_API_TOKEN" in opts.env && opts.env.CLOUDFLARE_API_TOKEN === undefined, "the key is taken out");
    }
  }
});

test("a build or bundle that fails is reported with its step", () => {
  const b = recorder({ match: "npm run build", stderr: "tsc: nope" });
  const build = bundleCheck(project, worktree(), b.runner);
  assert.deepEqual([build.ok, build.step, build.error], [false, "build", "tsc: nope"]);
  assert.equal(b.calls.length, 1);
  const bundle = bundleCheck(project, worktree(), recorder({ match: "wrangler", stderr: "Could not resolve ./gone" }).runner);
  assert.deepEqual([bundle.ok, bundle.step, bundle.error], [false, "bundle", "Could not resolve ./gone"]);
});

test("bundle check refuses a folder that isn't the project's, and a foreign route", () => {
  const { runner, calls } = recorder();
  assert.match(bundleCheck(project, worktree({ lab: null }), runner).error ?? "", /no lab\.json/);
  assert.match(bundleCheck(project, worktree({ lab: { name: "inkchime", url: "https://x" } }), runner).error ?? "", /inkchime/);
  assert.match(bundleCheck(project, worktree({ route: "brightloopapps.com/*" }), runner).error ?? "", /route/);
  assert.equal(calls.length, 0);
});

test("--dir only ever means a dry run", () => {
  const cli = (...argv: string[]) => parseCli(argv, {});
  assert.deepEqual(cli("sayfold", "--dry-run", "--dir", "/wt/x"), { mode: "bundle", project: "sayfold", dir: "/wt/x" });
  assert.deepEqual(cli("sayfold", "--dir=/wt/x", "--dry-run"), { mode: "bundle", project: "sayfold", dir: "/wt/x" });
  assert.deepEqual(parseCli(["sayfold", "--dir", "/wt/x"], { DRY_RUN: "1" }), { mode: "bundle", project: "sayfold", dir: "/wt/x" });
  // Without --dry-run, with --restore, or without a folder, it refuses rather than deploy the main checkout.
  for (const argv of [["sayfold", "--dir", "/wt/x"], ["sayfold", "--dir=/wt/x"], ["sayfold", "--dir", "/wt/x", "--restore"], ["sayfold", "--dir", "/wt/x", "--dry-run", "--restore"], ["sayfold", "--dir", "--dry-run"], ["sayfold", "--dry-run", "--dir"], ["sayfold", "--dry-run", "--dir="]]) {
    assert.equal(cli(...argv).mode, "error", argv.join(" "));
  }
});

test("without --dir the command line means what it always did", () => {
  assert.deepEqual(parseCli(["sayfold"], {}), { mode: "deploy", project: "sayfold", dryRun: false });
  assert.deepEqual(parseCli(["sayfold", "--dry-run"], {}), { mode: "deploy", project: "sayfold", dryRun: true });
  assert.deepEqual(parseCli(["sayfold"], { DRY_RUN: "1" }), { mode: "deploy", project: "sayfold", dryRun: true });
  assert.deepEqual(parseCli(["sayfold", "--restore"], {}), { mode: "restore", project: "sayfold" });
});

test("an unknown flag is refused, so a typo never becomes a real deploy", () => {
  for (const flag of ["--dryrun", "--dry-run=1", "--dry_run", "--Dry-Run", "-n", "--restored", "--dirr=/wt/x"]) {
    const r = parseCli(["sayfold", flag], {});
    assert.equal(r.mode, "error", flag);
    assert.ok(r.mode === "error" && r.error.includes(flag));
  }
  assert.equal(parseCli(["sayfold", "--dry-run", "--dir", "/wt/x", "--outdir"], {}).mode, "error");
});
