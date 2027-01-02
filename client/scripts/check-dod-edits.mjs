// Pre-commit guard (D0126): the text of a DoD that already passed may change only together with a new verdict. Ten
// passed tasks had their DoD rewritten afterwards, so each pass vouched for words nobody had judged.
// Usage: node client/scripts/check-dod-edits.mjs   (run from the repo root by .githooks/pre-commit)
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const criteria = (text) => new Map([...text.matchAll(/^\s*verification (\w+DoD) : Test \{.*?procedureText = "((?:[^"\\]|\\.)*)"/gm)].map((m) => [m[1], m[2]]));
const verdicts = (text, dod) => [...text.matchAll(new RegExp(`^\\s*part ${dod}R\\d+ : TestResult \\{([^}]*)`, "gm"))].map((m) => m[1]);

/** DoDs whose text differs from `before` although they had passed and no verdict was added. */
export function unjudgedEdits(before, after) {
  const now = criteria(after);
  return [...criteria(before)].filter(([dod, was]) => {
    const text = now.get(dod), old = verdicts(before, dod);
    return text !== undefined && text !== was && /VerdictKind::pass\b/.test(old.at(-1) ?? "") && verdicts(after, dod).length <= old.length;
  }).map(([dod]) => dod);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  const files = git("diff", "--cached", "--name-only", "--diff-filter=M", "--", ".tracking/*.sysml").split("\n").filter(Boolean);
  const bad = files.flatMap((f) => unjudgedEdits(git("show", `HEAD:${f}`), git("show", `:${f}`)).map((d) => `${f}: ${d}`));
  for (const b of bad) console.error(`check-dod-edits: ${b} already passed. Put evidence in a RAN comment, or record a new verdict on the new text in this commit.`);
  if (bad.length) process.exit(1);
}
