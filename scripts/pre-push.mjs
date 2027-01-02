#!/usr/bin/env node
// The CI checks, run before a push to main so that broken code never reaches GitHub. Run by .githooks/pre-push,
// which passes git's ref lines on stdin. Bypass once: SKIP_PREPUSH=1.
//
// Dependency audits are left to CI: an advisory published upstream must not block an unrelated push.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SHIPPED } from "./shipped-paths.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// A hook inherits GIT_DIR and friends, which would redirect any git command a test runs in a temp directory.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();

const CHECKED = ["client", "server", "scripts", "manifest.json", "versions.json", ".github", ".githooks"];

function fail(message) {
  console.error(`pre-push: ${message}`);
  console.error("pre-push: push refused. Fix it, or bypass once with SKIP_PREPUSH=1.");
  process.exit(1);
}

function run(label, command, args, cwd = ".", extra = {}) {
  console.log(`pre-push: ${label}`);
  const r = spawnSync(command, args, { cwd: join(root, cwd), env: { ...env, ...extra }, stdio: "inherit",
    shell: process.platform === "win32" });
  if (r.status !== 0) fail(`${label} failed`);
}

const refs = readFileSync(0, "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));
const main = refs.find(([, , remoteRef]) => remoteRef === "refs/heads/main");
if (!main || /^0+$/.test(main[1])) process.exit(0);
const [, local, , remote] = main;

const range = /^0+$/.test(remote) ? local : `${remote}..${local}`;
const changed = (paths) => git("diff", "--name-only", range, "--", ...paths) !== "";

run("version records agree", "node", ["scripts/check-version-sync.mjs"]);
run("project edits to the engine survive", "node", ["scripts/check-project-edits.mjs"]);
run("dispositions are judged by a person", "node", ["client/scripts/check-dispositions.mjs"]);
if (git("ls-files", "-s", ".githooks").split("\n").some((l) => !l.startsWith("100755"))) fail("a git hook is not executable");
if (!changed(CHECKED)) process.exit(0);

if (git("rev-parse", "HEAD") !== local) fail("the pushed commit is not checked out, so it cannot be tested");
if (git("status", "--porcelain", "--", ...CHECKED) !== "") fail("uncommitted changes would be tested instead of the pushed commit");

// A product change reaches main only with its release, so the daily release check cannot fall behind.
if (changed(SHIPPED)) {
  const version = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).version;
  // Ask the remote: release tags are created on GitHub and may not have been fetched.
  const released = git("ls-remote", "--tags", "origin", `refs/tags/${version}`);
  if (released) fail("shipped files changed without a version bump (node scripts/bump-version.mjs patch)");
}

if (changed(["server", "client"])) {
  run("clippy", "cargo", ["clippy", "--all-targets", "--locked", "--", "-D", "warnings"], "server");
  const llvmCov = spawnSync("cargo", ["llvm-cov", "--version"], { cwd: join(root, "server"), env }).status === 0;
  if (llvmCov) run("server tests with coverage floor", "cargo", ["llvm-cov", "--locked", "--fail-under-lines", "89", "--summary-only"], "server");
  else {
    console.warn("pre-push: cargo-llvm-cov is not installed, so the server coverage floor is checked only in CI");
    run("server tests", "cargo", ["test", "--locked"], "server");
  }
  run("server binary", "cargo", ["build", "--locked"], "server");
  run("client typecheck", "npx", ["tsc", "--noEmit"], "client");
  run("e2e typecheck", "npx", ["tsc", "-p", "tsconfig.e2e.json"], "client");
  run("client build", "npm", ["run", "build"], "client");
  run("client tests with coverage floors", "npm", ["run", "test:cov"], "client", { SELFSYNC_REQUIRE_E2E: "1" });
}
