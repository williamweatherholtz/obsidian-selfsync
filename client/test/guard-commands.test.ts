// The guards as the hooks and CI run them (issue036): a real repository, the real command, its exit code. Their
// functions had tests while the command around them had none, so a guard that never refused would have passed.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const script = (name: string) => resolve(__dirname, "../scripts", name);
// A hook exports GIT_DIR and GIT_INDEX_FILE; inherited, they would point this test at the real repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
let root: string;
const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=", ...a], { cwd: root, env, encoding: "utf8" });
const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const commit = () => { git("add", "-A"); git("commit", "-qm", "x"); };
const run = (name: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [script(name), ...args], { cwd: root, env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "guards-")); git("init", "-q"); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("check-dispositions", () => {
  const model = (judge: string) => {
    put(".tracking/actors.sysml", "part owner : Person { }\npart bot : Actor { }");
    put(".tracking/deep/er/verdicts.sysml", `#Dispositions dependency from accept to issueX;\npart acceptR1 : TestResult { :>> outcome = VerdictKind::pass; :>> judgedBy = "${judge}"; }`);
    put(".tracking/notes.md", "#Dispositions dependency from nobody to issueY;");
    put("elsewhere.sysml", "#Dispositions dependency from nobody to issueZ;");
  };
  it("passes a model whose verdicts are a person's, reading every .sysml under .tracking and nothing else", () => {
    model("owner");
    expect(run("check-dispositions.mjs", root)).toEqual({ code: 0, err: "", out: "check-dispositions: all 1 disposition edges carry a person's verdict.\n" });
  });
  it("fails and names the edge otherwise", () => {
    model("bot");
    const r = run("check-dispositions.mjs", root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("accept closes issueX, but its verdict is bot's, not a person's");
  });
  it("checks this repository when no root is given", () => {
    const r = run("check-dispositions.mjs");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/all [1-9]\d* disposition edges/);
  });
});

describe("check-dod-edits", () => {
  const dod = (text: string, extra = "") => `verification xDoD : Test { :>> procedureText = "${text}"; }\npart xDoDR1 : TestResult { :>> outcome = VerdictKind::pass; }\n${extra}`;
  beforeEach(() => { put(".tracking/d/a.sysml", dod("was")); put(".tracking/b.sysml", dod("was")); put("other.sysml", dod("was")); commit(); });
  it("refuses a staged rewording of a passed DoD, and names its file", () => {
    put(".tracking/d/a.sysml", dod("is")); git("add", "-A");
    const r = run("check-dod-edits.mjs");
    expect(r.code).toBe(1);
    expect(r.err).toContain(".tracking/d/a.sysml: xDoD already passed");
    expect(r.err).not.toContain("b.sysml");
  });
  it("lets through what is not staged, not in .tracking, newly added, or judged again", () => {
    put(".tracking/b.sysml", dod("unstaged"));
    expect(run("check-dod-edits.mjs")).toEqual({ code: 0, out: "", err: "" });
    put("other.sysml", dod("is")); put(".tracking/new.sysml", dod("new"));
    put(".tracking/b.sysml", dod("is", "part xDoDR2 : TestResult { :>> outcome = VerdictKind::pass; }\n"));
    git("add", "-A");
    expect(run("check-dod-edits.mjs")).toEqual({ code: 0, out: "", err: "" });
  });
});

describe("check-staged-test-imports", () => {
  const name = "check-staged-test-imports.mjs";
  it("refuses a staged test whose module exists on disk but is not in the commit", () => {
    put("client/src/mod.ts", ""); put("client/test/deep/a.test.ts", `import { a } from "../../src/mod";`); put("client/test/b.spec.ts", `import "../src/mod";`);
    git("add", "client/test");
    const r = run(name);
    expect(r.code).toBe(1);
    expect(r.err).toContain("client/test/deep/a.test.ts imports ../../src/mod, which is not in this commit");
    expect(r.err).toContain("client/test/b.spec.ts imports ../src/mod");
    git("add", "client/src");
    expect(run(name)).toEqual({ code: 0, out: "", err: "" });
  });
  it("judges the staged text, and only tests", () => {
    put("client/test/a.test.ts", `import { a } from "./absent";`); git("add", "-A");
    put("client/test/a.test.ts", "");
    expect(run(name).code, "the fix is on disk, not in the commit").toBe(1);
    git("add", "-A");
    for (const p of ["client/test/helper.ts", "docs/client/test/a.test.ts", "client/test/a.test.tsx"]) put(p, `import { a } from "./absent";`);
    git("add", "-A");
    expect(run(name)).toEqual({ code: 0, out: "", err: "" });
  });
  it("resolves every extension a test may leave out", () => {
    for (const e of [".ts", ".tsx", ".js", ".mjs", ".json", "/index.ts"]) put(`client/src/m${e.replace(/\W/g, "")}${e}`, "");
    put("client/src/full.css", "");
    put("client/test/a.test.ts", ["mts", "mtsx", "mjs", "mmjs", "mjson", "mindexts", "full.css"].map((m) => `import "../src/${m}";`).join("\n"));
    git("add", "-A");
    expect(run(name)).toEqual({ code: 0, out: "", err: "" });
  });
});
