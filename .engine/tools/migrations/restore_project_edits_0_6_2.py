"""Put back the project-authored text the 0.6.2 resync overwrote. Run from the project root."""
import subprocess

OLD = "bac5c7f"


def show(path):
    return subprocess.check_output(["git", "show", f"{OLD}:{path}"], text=True, encoding="utf-8")


def read(path):
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def write(path, text):
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


# reverify.toml: the project's commands, plus the [demo] table the new engine reads.
R = ".engine/contracts/reverify.toml"
new = read(R)
write(R, show(R).rstrip("\n") + "\n\n" + new[new.index("# D0444"):])

HEAD = "## Finding dispositions when the owner is away"
for path in (".engine/skills/decision-surfacing/SKILL.md", ".claude/skills/decision-surfacing/SKILL.md"):
    old, cur = show(path), read(path)
    if HEAD in cur:
        continue
    start = old.index(HEAD)
    end = old.find("\n## ", start + 3)
    section = old[start:] if end < 0 else old[start:end + 1]
    nxt = old[end + 1:].split("\n", 1)[0] if end >= 0 else ""
    at = cur.find("\n" + nxt) + 1 if nxt else 0
    if at > 0:
        write(path, cur[:at] + section + cur[at:])
    else:
        write(path, cur.rstrip("\n") + "\n\n" + section)
print("restored")
