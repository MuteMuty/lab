#!/usr/bin/env node
// Deploy a lab project with the scoped Cloudflare key, smoke-test it live,
// and roll back automatically if the smoke test, or the project's own post-deploy check, fails.
// CLI: deploy.ts <project> [--dry-run]                    prints JSON, exit 1 unless ok
//      deploy.ts <project> --dry-run --dir <worktree>     builds and bundles that folder with wrangler, uploads nothing
//      deploy.ts <project> --restore
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LAB, run, readJson, findProject, loadContract, projectDir, type Contract, type Project, type Runner } from "./lib.ts";
import { smoke, type SmokeReport } from "./smoke.ts";

export type Route = { pattern: string; custom_domain?: boolean };
export type DeployOptions = {
  dryRun?: boolean;
  contract?: Pick<Contract, "commands" | "worker" | "url"> | null;
  dir?: string;
  env?: Record<string, string>;
  runner?: Runner;
  smokeFn?: (name: string) => Promise<SmokeReport>;
  sleep?: (ms: number) => Promise<unknown>;
  worker?: string;
  subdomain?: string;
  routes?: Route[];
  stateFile?: string;
};
export type DeployResult = {
  project: string;
  ok: boolean;
  wasHealthy: boolean | null;
  versionId: string | null;
  previousVersionId: string | null;
  smoke: SmokeReport | null;
  /** The project's own post-deploy check (lab.json commands.postdeploy), if it has one and it ran: the last try's result and how many tries ran. */
  check?: { ok: boolean; output: string; tries: number };
  rolledBack: boolean;
  urls?: string[];
  step?: "build" | "deploy" | "smoke";
  error?: string;
  rollbackError?: string;
  dryRun?: boolean;
};
export type RestoreResult = {
  project: string; ok: boolean; action: "none" | "rollback failed" | "rolled back";
  needsErik?: boolean; versionId?: string; error?: string;
};
export type BundleResult = {
  project: string; dir: string; ok: boolean; dryRun: true;
  step?: "build" | "bundle"; output?: string; error?: string;
};
type State = Record<string, { versionId: string; at: string }>;

export const ENV_FILE = join(LAB, ".secrets", "cloudflare.env");
export const STATE_FILE = join(LAB, "nightshift-state.json");
const ZONE = "brightloopapps.com";

function readState(file: string): State {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
}
function rememberGood(file: string, project: string, versionId: string | null) {
  if (!versionId) return;
  const s = readState(file);
  s[project] = { versionId, at: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
}

/** Route patterns from the project's wrangler config (jsonc or toml). */
export function readRoutes(dir: string): Route[] {
  for (const f of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
    const path = join(dir, f);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    return [...text.matchAll(/pattern"?\s*[:=]\s*"([^"]+)"/g)].map((m) => ({ pattern: m[1]! }));
  }
  return [];
}

/** A project may only serve on its own subdomain (or workers.dev). */
export function routeProblem(routes: Route[], subdomain: string | undefined): string | null {
  for (const r of routes) {
    if (r.pattern !== `${subdomain}.${ZONE}`) return `route "${r.pattern}" is not allowed (only ${subdomain}.${ZONE})`;
  }
  return null;
}
/** Serving, even if a required header is missing. That's what a version needs to be worth rolling back to (lab#177). */
const isUp = (r: SmokeReport | null | undefined) => !!(r?.ok || r?.up);
const missingHeaders = (r: SmokeReport) => "the site is up, but required headers are missing: " +
  r.results.filter((x) => x.missing).map((x) => `${x.path} (${x.missing!.join(", ")})`).join("; ");

const SMOKE_TRIES = 6;
const SMOKE_WAIT_MS = 10_000;
const CHECK_TIMEOUT_MS = 30_000;
// How long a failing post-deploy check is retried once the smoke test passes, while the edge finishes spreading the new version.
const SETTLE_WAIT_MS = 20_000;
const SETTLE_DEFAULT_S = 180;
const SETTLE_MAX_S = 300;
const settleSeconds = (s: unknown) => (typeof s === "number" && s >= 0 ? Math.min(s, SETTLE_MAX_S) : SETTLE_DEFAULT_S);

export function loadEnvFile(path = ENV_FILE): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*"?([^"\n]*)"?\s*$/);
      if (m) env[m[1]!] = m[2]!;
    }
  } catch {}
  return env;
}

function latestVersion(stdout: string): string | null {
  try {
    const list: { created_on?: string; versions?: { version_id?: string }[] }[] = JSON.parse(stdout);
    const sorted = [...list].sort((a, b) => String(b.created_on).localeCompare(String(a.created_on)));
    return sorted[0]?.versions?.[0]?.version_id ?? null;
  } catch {
    return null;
  }
}

export async function deploy(projectName: string, opts: DeployOptions = {}): Promise<DeployResult> {
  const p = opts.contract ? null : findProject(projectName);
  const contract = opts.contract ?? (p && loadContract(p));
  const dir = opts.dir ?? projectDir(p!);
  const env = opts.env ?? loadEnvFile();
  const runner = opts.runner ?? run;
  const smokeFn = opts.smokeFn ?? ((name: string) => smoke(name));
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const result: DeployResult = { project: projectName, ok: false, wasHealthy: null, versionId: null, previousVersionId: null, smoke: null, rolledBack: false };

  if (!contract) return { ...result, error: "project has no lab.json" };
  const worker = opts.worker ?? contract.worker ?? p?.worker;
  const subdomain = opts.subdomain ?? p?.subdomain ?? worker;
  const badRoute = routeProblem(opts.routes ?? readRoutes(dir), subdomain);
  if (badRoute) return { ...result, error: badRoute };
  const stateFile = opts.stateFile ?? STATE_FILE;
  if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
    return { ...result, error: "scoped Cloudflare token missing (~/brightloop-lab/.secrets/cloudflare.env)" };
  }
  const sh = (command: string) => runner("sh", ["-c", command], { cwd: dir, env });

  // Only a version that was serving fine is worth rolling back to.
  result.wasHealthy = isUp(await smokeFn(projectName));
  const prev = runner("npx", ["wrangler", "deployments", "list", "--json"], { cwd: dir, env });
  result.previousVersionId = prev.code === 0 ? latestVersion(prev.stdout) : null;
  if (result.wasHealthy && !opts.dryRun) rememberGood(stateFile, projectName, result.previousVersionId);

  if (contract.commands?.build) {
    const b = sh(contract.commands.build);
    if (b.code !== 0) return { ...result, step: "build", error: b.stderr.slice(-2000) };
  }
  if (opts.dryRun) return { ...result, ok: true, dryRun: true };

  const d = sh(contract.commands?.deploy ?? "npx wrangler deploy");
  if (d.code !== 0) return { ...result, step: "deploy", error: (d.stderr || d.stdout).slice(-2000) };
  result.versionId = d.stdout.match(/Current Version ID:\s*([0-9a-f-]{36})/)?.[1] ?? null;
  // A new project's *.workers.dev preview URL is only known from wrangler's output.
  result.urls = [...new Set(d.stdout.match(/https:\/\/[^\s]+/g) ?? [])];

  // The project's own check of the live site counts as part of the smoke test (lab#139). It gets no Cloudflare key.
  // For a few minutes after a deploy the edge can still serve a mix of old and new files, so a failing check is
  // retried for a settle window, as long as the smoke test keeps passing. The window counts real time, waits included.
  const settled = async (): Promise<boolean> => {
    const command = contract.commands?.postdeploy;
    if (!command) return true;
    const url = contract.url.replace(/\/$/, "");
    const windowMs = settleSeconds(contract.commands?.postdeploySettleSeconds) * 1000;
    const started = Date.now();
    for (let tries = 1, slept = 0; ; tries++) {
      const c = runner("sh", ["-c", command.replaceAll("{url}", () => url)], { cwd: dir, env: NO_KEYS, timeout: CHECK_TIMEOUT_MS });
      result.check = { ok: c.code === 0, output: (c.stdout + c.stderr).trim().slice(-2000), tries };
      if (result.check.ok) return true;
      if (Math.max(slept, Date.now() - started) + SETTLE_WAIT_MS > windowMs) return false;
      await sleep(SETTLE_WAIT_MS);
      slept += SETTLE_WAIT_MS;
      result.smoke = await smokeFn(projectName);
      if (!result.smoke.ok) return false;
    }
  };
  for (let i = 0; i < SMOKE_TRIES; i++) {
    result.smoke = await smokeFn(projectName);
    if (result.smoke.ok) break;
    if (i < SMOKE_TRIES - 1) await sleep(SMOKE_WAIT_MS);
  }
  if (result.smoke?.ok && (await settled())) {
    rememberGood(stateFile, projectName, result.versionId);
    return { ...result, ok: true };
  }
  if (result.previousVersionId && result.wasHealthy) {
    const rb = runner("npx", ["wrangler", "rollback", result.previousVersionId, "--message", "night shift auto-rollback", "-y"], { cwd: dir, env });
    result.rolledBack = rb.code === 0;
    if (rb.code !== 0) result.rollbackError = rb.stderr.slice(-1000);
  }
  // The last try decides: a check that failed earlier doesn't matter if the smoke test itself failed last.
  if (result.smoke?.ok && result.check?.ok === false) result.error = "the project's post-deploy check failed (see check.output)";
  return { ...result, step: "smoke" };
}

/** Recovery: if the live site is broken, roll back to the last version known to be good. */
export async function restore(projectName: string, opts: DeployOptions = {}): Promise<RestoreResult> {
  const p = opts.contract ? null : findProject(projectName);
  const dir = opts.dir ?? projectDir(p!);
  const env = opts.env ?? loadEnvFile();
  const runner = opts.runner ?? run;
  const smokeFn = opts.smokeFn ?? ((name: string) => smoke(name));
  const stateFile = opts.stateFile ?? STATE_FILE;
  const before = await smokeFn(projectName);
  if (before?.ok) return { project: projectName, ok: true, action: "none" };
  // Up, but without a header lab.json asks for: that needs a fixed deploy, and an older version may not have it either.
  if (isUp(before)) return { project: projectName, ok: false, action: "none", error: missingHeaders(before) };
  const good = readState(stateFile)[projectName]?.versionId;
  if (!good) return { project: projectName, ok: false, needsErik: true, action: "none", error: "no known good version to roll back to" };
  const rb = runner("npx", ["wrangler", "rollback", good, "--message", "night shift recovery", "-y"], { cwd: dir, env });
  if (rb.code !== 0) return { project: projectName, ok: false, needsErik: true, action: "rollback failed", error: rb.stderr.slice(-1000) };
  const after = await smokeFn(projectName);
  return { project: projectName, ok: !!after?.ok, action: "rolled back", versionId: good, needsErik: !isUp(after), ...(after?.up ? { error: missingHeaders(after) } : {}) };
}

// Taken out of the environment for commands that never need the Cloudflare key: bundle and post-deploy checks.
const NO_KEYS: NodeJS.ProcessEnv = {
  CLOUDFLARE_API_TOKEN: undefined, CLOUDFLARE_API_KEY: undefined, CLOUDFLARE_ACCOUNT_ID: undefined, CF_API_TOKEN: undefined, CF_API_KEY: undefined,
};

/**
 * Build `dir` (a worktree's folder with the project's lab.json) and let wrangler bundle it, before anything is
 * merged (lab#111). It never uploads: the wrangler arguments are fixed here with --dry-run, the project's own
 * deploy command isn't used, and the Cloudflare key is never read.
 */
export function bundleCheck(p: Project, dir: string, runner: Runner = run): BundleResult {
  const result: BundleResult = { project: p.name, dir, ok: false, dryRun: true };
  const contract = readJson<Contract | null>(join(dir, "lab.json"), null);
  if (!contract) return { ...result, error: `no lab.json in ${dir}` };
  if (contract.name && contract.name !== p.name) return { ...result, error: `${dir} is ${contract.name}, not ${p.name}` };
  const badRoute = routeProblem(readRoutes(dir), p.subdomain ?? contract.worker ?? p.worker);
  if (badRoute) return { ...result, error: badRoute };

  if (contract.commands?.build) {
    const b = runner("sh", ["-c", contract.commands.build], { cwd: dir, env: NO_KEYS });
    if (b.code !== 0) return { ...result, step: "build", error: (b.stderr || b.stdout).slice(-2000) };
  }
  const outdir = mkdtempSync(join(tmpdir(), "nightshift-bundle-"));
  try {
    const w = runner("npx", ["wrangler", "deploy", "--dry-run", "--outdir", outdir], { cwd: dir, env: NO_KEYS });
    if (w.code !== 0) return { ...result, step: "bundle", error: (w.stderr || w.stdout).slice(-2000) };
    return { ...result, ok: true, output: (w.stdout + w.stderr).trim().slice(-2000) };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

export type Cli =
  | { mode: "deploy"; project: string; dryRun: boolean }
  | { mode: "restore"; project: string }
  | { mode: "bundle"; project: string; dir: string }
  | { mode: "error"; error: string };

/**
 * `argv` without node and the script. An unknown flag is refused, so a typo (--dryrun) never becomes a real deploy.
 * --dir is refused unless it's a dry run: only the main checkout is ever deployed.
 */
export function parseCli(argv: string[], env: NodeJS.ProcessEnv): Cli {
  const project = argv[0]!;
  const unknown = argv.slice(1).find((a) => a.startsWith("-") && !["--dry-run", "--restore", "--dir"].includes(a) && !a.startsWith("--dir="));
  if (unknown) return { mode: "error", error: `unknown flag ${unknown} (known: --dry-run, --dir <worktree>, --restore)` };
  const dryRun = argv.includes("--dry-run") || env.DRY_RUN === "1";
  const restoring = argv.includes("--restore");
  const at = argv.findIndex((a) => a === "--dir" || a.startsWith("--dir="));
  if (at < 0) return restoring ? { mode: "restore", project } : { mode: "deploy", project, dryRun };
  if (!dryRun || restoring) return { mode: "error", error: "--dir only works with --dry-run: a real deploy always uses the project's main checkout" };
  const dir = argv[at] === "--dir" ? argv[at + 1] : argv[at]!.slice("--dir=".length);
  if (!dir || dir.startsWith("--")) return { mode: "error", error: "--dir needs a folder" };
  return { mode: "bundle", project, dir: resolve(dir) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const cli = parseCli(process.argv.slice(2), process.env);
  const r = cli.mode === "error" ? { ok: false, error: cli.error }
    : cli.mode === "restore" ? await restore(cli.project)
    : cli.mode === "bundle" ? bundleCheck(findProject(cli.project), cli.dir)
    : await deploy(cli.project, { dryRun: cli.dryRun });
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 1;
}
