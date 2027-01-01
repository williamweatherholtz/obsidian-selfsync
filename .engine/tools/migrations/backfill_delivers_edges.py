"""Backfill the #Delivers edge keel 0.6.2 requires (D0515) on sprints 1-10 (D0067).

Basis: each sprint's refine gate states "Scope is the <task> task", and that task
is the edge target. Idempotent. Run from the project root.
"""
import glob
import re

done = 0
files = sorted(glob.glob(".tracking/delivery/sprint*_*.sysml"))
for path in files:
    with open(path, encoding="utf-8", newline="") as f:
        text = f.read()
    if "#Delivers dependency" in text:
        continue
    task = re.search(r"Scope is the ([A-Za-z0-9]+) task", text)
    charter = re.search(r"^([ \t]*)#CharteredBy dependency from (\w+) to \w+;(\r?\n)", text, re.M)
    if not task or not charter:
        raise SystemExit("no recorded basis in " + path)
    indent, story, eol = charter.groups()
    edge = f"{indent}#Delivers dependency from {story} to {task.group(1)};{eol}"
    text = text[:charter.end()] + edge + text[charter.end():]
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    done += 1
print(f"{len(files)} sprint files, {done} edges added")
