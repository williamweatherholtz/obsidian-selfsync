"""Re-apply project-local schema after `keel migrate` resyncs .engine/ (D0045/D0050).

Usage: run from the project root. Restores the codeaudit module and the PROJECT
marker block from HEAD; keeps upstream's new relationships.sysml content.
"""
import subprocess

REL = ".engine/schema/core/relationships.sysml"
old = subprocess.check_output(["git", "show", "HEAD:" + REL], text=True, encoding="utf-8")
block = old[old.index("    // ---- PROJECT markers"):old.rindex("}")]
with open(REL, encoding="utf-8") as f:
    new = f.read()
if "// ---- PROJECT markers" not in new:
    i = new.rindex("}")
    with open(REL, "w", encoding="utf-8", newline="") as f:
        f.write(new[:i] + "\n" + block + new[i:])
subprocess.check_call(["git", "checkout", "-q", "HEAD", "--", ".engine/schema/codeaudit"])
print("restored")
