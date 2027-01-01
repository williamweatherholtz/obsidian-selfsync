#!/usr/bin/env node
// `keel migrate` rewrites .engine/ and .claude/ and drops text this project wrote there (issue024). Each entry is a file and a
// string that exists only because of the project. Restore with .engine/tools/migrations/restore_project_*.py.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const EDITS = [
  [".engine/contracts/reverify.toml", '"cd server && cargo test --locked"'],
  [".engine/contracts/reverify.toml", '"cd client && npm test"'],
  [".engine/skills/decision-surfacing/SKILL.md", "## Finding dispositions when the owner is away"],
  [".claude/skills/decision-surfacing/SKILL.md", "## Finding dispositions when the owner is away"],
  [".engine/schema/core/relationships.sysml", "// ---- PROJECT markers"],
  [".engine/schema/codeaudit/codeelement.sysml", "enum def InvariantSafety"],
  [".claude/settings.json", "/.claude/hooks/session-start.sh"],
];

const lost = EDITS.filter(([file, text]) => {
  try { return !readFileSync(join(root, file), "utf8").includes(text); } catch { return true; }
});
for (const [file, text] of lost) console.error(`check-project-edits: ${file} lost: ${text}`);
if (lost.length) process.exit(1);
console.log(`check-project-edits: all ${EDITS.length} project edits present.`);
