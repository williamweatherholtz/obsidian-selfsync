#!/usr/bin/env python3
"""Engine vintage resync 0.4.1 -> keel 0.6.2 (project D0117; D0067 migration; the D0050/D0057 pattern reapplied).

`keel migrate .` verifies the migrated tree with the project's own gate and REVERTS atomically when it fails. On this
tree it fails every time for one reason: the migrate overwrites `.engine/schema/codeaudit/codeelement.sysml` with the
stock module, which 0.6.2 redesigned (D0148), while `.tracking/architecture/elements.sysml` records 169 CodeElements in
the project's vocabulary. Mapping those would destroy recorded audit judgment, so the project-owned schema is kept.

  0. `keel migrate --no-verify .`     the engine's own step WITHOUT the auto-revert (tree written, UNVERIFIED)
  1. restore the project-owned files the migrate overwrote, from the base ref
       .engine/schema/codeaudit/codeelement.sysml   (sentinel `serializedActor`, a member only the project declares)
       .engine/contracts/activation.toml            (this project's process set)
  2. re-run the 2026-09-07 transform (idempotent): project markers re-declared, processes reshaped, #Covers hoisted
  3. backfill `#Delivers` (D0515) on each sprint Story from the sprint file's OWN recorded text. A backfill with a
     recorded basis, never a guess: the delivered item must be named in the file and defined exactly once under
     .tracking, else the step refuses and names the sprint.
  4. `keel sync-claude .`             regenerates the Claude surface stamped by this binary
  5. control totals; the caller then runs `keel gate --workspace .`

Usage:  KEEL_BIN=/path/to/keel python3 .engine/tools/migrations/2026-12-07-engine-vintage-0-6-2-resync.py [--apply] [--base-ref REF] [ROOT]
Dry-run by default (step 3 is reported either way; steps 0, 1 and 4 only run with --apply).
"""
import glob, io, os, re, subprocess, sys

PROJECT_OWNED = {
    ".engine/schema/codeaudit/codeelement.sysml": "serializedActor",
    ".engine/contracts/activation.toml": "Process activation (D0138)",
}
DELIVERED = re.compile(r"delivered (?:backlog )?item (\w+)")
STORY = re.compile(r"part (\w+) : Story\b")


def rd(p): return io.open(p, encoding="utf-8", newline="").read()
def wr(p, t, apply):
    if apply: io.open(p, "w", encoding="utf-8", newline="").write(t)
def git_show(root, ref, rel):
    r = subprocess.run(["git", "show", f"{ref}:{rel}"], cwd=root, capture_output=True, text=True, encoding="utf-8")
    return r.stdout if r.returncode == 0 else None


def tracking_text(root):
    return "\n".join(rd(p) for p in glob.glob(os.path.join(root, ".tracking", "**", "*.sysml"), recursive=True))


def backfill_delivers(root, apply):
    """Returns (sprints, already, added, refused). Idempotent: a file that already carries #Delivers is skipped."""
    everything = tracking_text(root)
    sprints = already = added = 0
    refused = []
    for path in sorted(glob.glob(os.path.join(root, ".tracking", "delivery", "sprint*.sysml"))):
        text = rd(path); name = os.path.basename(path)
        story = STORY.search(text)
        if not story: continue
        sprints += 1
        if "#Delivers" in text: already += 1; continue
        named = sorted(set(DELIVERED.findall(text)))
        if len(named) != 1: refused.append(f"{name}: delivered item named {len(named)} times ({named})"); continue
        item = named[0]
        defs = len(re.findall(rf"^\s*(?:action(?:\s+def)?|part)\s+{item}\s*[:{{;]", everything, flags=re.M))
        if defs != 1: refused.append(f"{name}: {item} is defined {defs} times under .tracking, need exactly 1"); continue
        edge = f"#Delivers dependency from {story.group(1)} to {item};"
        anchor = re.search(rf"^(\s*)#CharteredBy dependency from {story.group(1)} to \w+;\n", text, flags=re.M)
        if anchor: text = text[:anchor.end()] + anchor.group(1) + edge + "\n" + text[anchor.end():]
        else: refused.append(f"{name}: no #CharteredBy line to place the edge beside"); continue
        wr(path, text, apply); added += 1
    return sprints, already, added, refused


def main(argv):
    apply = "--apply" in argv
    base = argv[argv.index("--base-ref") + 1] if "--base-ref" in argv else "HEAD"
    roots = [a for a in argv[1:] if not a.startswith("--") and a != base]
    root = os.path.abspath(roots[0] if roots else ".")
    keel = os.environ.get("KEEL_BIN") or os.path.join(root, ".keel", "bin", "keel")
    print(f"root={root} mode={'APPLY' if apply else 'dry-run'} base={base} keel={keel}")
    print("[0] keel migrate --no-verify .", "(run)" if apply else "(would run)")
    if apply:
        r = subprocess.run([keel, "migrate", "--no-verify", "."], cwd=root)
        if r.returncode != 0: print("[0] migrate failed"); return 2
    restored = 0
    for rel, sentinel in PROJECT_OWNED.items():
        p = os.path.join(root, rel)
        cur = rd(p) if os.path.exists(p) else ""
        if sentinel not in cur:
            src = git_show(root, base, rel); assert src, rel
            wr(p, src, apply); restored += 1; print(f"[1] restore {rel}")
    t = subprocess.run([sys.executable, "-I", os.path.join(root, ".engine/tools/migrations/2026-09-07-engine-vintage-resync.py"),
                        *(["--apply"] if apply else []), "--base-ref", base, root], capture_output=True, text=True)
    print("[2]", (t.stdout.strip().splitlines() or [""])[-1])
    sprints, already, added, refused = backfill_delivers(root, apply)
    print(f"[3] #Delivers: sprints={sprints} already={already} added={added} refused={len(refused)}")
    for r in refused: print("    REFUSED", r)
    print("[4] keel sync-claude .", "(run)" if apply else "(would run)")
    if apply: subprocess.run([keel, "sync-claude", "."], cwd=root)
    rel = rd(os.path.join(root, ".engine/schema/core/relationships.sysml"))
    balanced = (already + added == sprints) and not refused
    print("[5] totals:", f"markers_declared={rel.count('metadata def')}", f"restored={restored}",
          f"sprints={sprints}", f"delivers_after={already + added}", f"balanced={balanced}")
    return 0 if balanced else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
