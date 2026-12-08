#!/bin/bash
# SessionStart (cloud sessions only): make the `keel` binary this project PINS available at .keel/bin/keel.
#
# keel is not part of this repo; it is built from the toolkit repo at the tag that
# .engine/contracts/engine-version.toml names. Every keel hook (.claude/settings.json, .githooks/pre-commit)
# looks at .keel/bin/keel first, and .keel/ is gitignored, so nothing here is committed. A fresh cloud
# container has no binary, which blocks every turn at the stop gate until one exists (D0117).
#
# Idempotent: it returns at once when .keel/bin/keel already reports the pinned version. The build cache
# lives outside the repo (~/.cache/keel-toolkit), so a changed pin rebuilds incrementally.
set -euo pipefail

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}"
PROJ=$(pwd)   # absolute: the build below changes directory

PIN=$(sed -n 's/^engine *= *"\(.*\)"/\1/p' .engine/contracts/engine-version.toml 2>/dev/null | head -n1) || PIN=
if [ -z "$PIN" ]; then
  echo "session-start: no engine pin in .engine/contracts/engine-version.toml - keel not installed" >&2
  exit 0
fi

BIN="$PROJ/.keel/bin/keel"
# sed reads all of keel's output (no SIGPIPE panic, which `| head -1` causes); line 1 is "keel <version>"
have() { [ -x "$BIN" ] && "$BIN" --version 2>/dev/null | sed -n '1s/^keel //p'; }
if [ "$(have)" = "$PIN" ]; then exit 0; fi

REPO=https://github.com/williamweatherholtz/sysmlv2-ai-toolkit
CACHE="${KEEL_TOOLKIT_CACHE:-$HOME/.cache/keel-toolkit}"
mkdir -p "$CACHE" "$PROJ/.keel/bin"
cd "$CACHE"

export GIT_LFS_SKIP_SMUDGE=1
if [ ! -d src/.git ]; then
  git clone --depth 1 --branch "v$PIN" "$REPO" src
else
  git -C src fetch --depth 1 origin tag "v$PIN"
  git -C src checkout -q "v$PIN"
fi

( cd src && cargo build --release --locked -p keel-cli --bin keel )

cp "$CACHE/src/target/release/keel" "$BIN.new"
mv "$BIN.new" "$BIN"

if [ "$(have)" != "$PIN" ]; then
  rm -f "$BIN"
  echo "session-start: built keel does not report the pinned version $PIN - binary removed" >&2
  exit 1
fi
echo "session-start: keel $PIN installed at .keel/bin/keel"
