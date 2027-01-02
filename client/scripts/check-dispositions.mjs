// A `#Dispositions` edge closes its finding in every keel lens, whether or not anyone judged it (sysmlv2-ai-toolkit
// issue 62). So an edge is allowed only once its Test carries a person's recorded, passing verdict (D0126).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @param {string} model every model file, joined @returns {{edges: number, faults: string[]}} */
export function checkDispositions(model) {
  const text = model.replace(/^\s*\/\/.*$/gm, "");
  const ai = new Set([...text.matchAll(/\bpart\s+(\w+)\s*:\s*Actor\s*\{[^}]*ActorKind::ai/g)].map((m) => m[1]));
  const edges = [...text.matchAll(/#Dispositions\s+dependency\s+from\s+(\w+)\s+to\s+(\w+)/g)];
  const faults = [];
  for (const [, test, finding] of edges) {
    const results = [...text.matchAll(new RegExp(`\\bpart\\s+${test}R(\\d+)\\s*:\\s*TestResult\\s*\\{([^}]*)\\}`, "g"))];
    const last = results.sort((a, b) => Number(a[1]) - Number(b[1])).at(-1)?.[2];
    const by = last?.match(/judgedBy\s*=\s*"(\w+)"/)?.[1];
    if (!last) faults.push(`${test} closes ${finding}, but nobody has judged it`);
    else if (!/outcome\s*=\s*VerdictKind::pass\b/.test(last)) faults.push(`${test} closes ${finding}, but its latest verdict is not a pass`);
    else if (!by || ai.has(by)) faults.push(`${test} closes ${finding}, but its verdict is ${by ?? "nobody"}'s, not a person's`);
  }
  return { edges: edges.length, faults };
}

const sysml = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name);
  return e.isDirectory() ? sysml(p) : p.endsWith(".sysml") ? [readFileSync(p, "utf8")] : [];
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const { edges, faults } = checkDispositions(sysml(join(root, ".tracking")).join("\n"));
  for (const f of faults) console.error(`check-dispositions: ${f}. Remove the edge until a person's verdict is recorded.`);
  if (faults.length) process.exit(1);
  console.log(`check-dispositions: all ${edges} disposition edges carry a person's verdict.`);
}
