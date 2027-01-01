#!/bin/bash
# Makes a fresh cloud session work like the owner's machine (D0124): the git hooks, the pinned keel, an actor and
# the client packages. Without it the pre-commit and pre-push gates are silently absent there. It acts only in a
# cloud session, skips whatever is already in place, and never stops a session from starting: a step that
# fails says so on stdout, which the session reads.
set -uo pipefail
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

git config core.hooksPath .githooks || echo "session-start: could not enable the git hooks"

mkdir -p .keel
[ -s .keel/actor ] || echo ai > .keel/actor

install_keel() {
  local version asset dir url tmp
  version=$(sed -n 's/^engine *= *"\(.*\)"/\1/p' .engine/contracts/engine-version.toml | head -n1)
  [ -n "$version" ] || { echo "session-start: no keel version is pinned"; return 1; }
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) asset=keel-linux-x86_64 ;;
    *) echo "session-start: keel has no build for $(uname -sm)"; return 1 ;;
  esac
  dir=".keel/bin/$version"
  [ -x "$dir/$asset" ] && return 0
  url="https://github.com/williamweatherholtz/sysmlv2-ai-toolkit/releases/download/v$version"
  tmp=$(mktemp -d) || return 1
  # Installed under its final name only after the checksum matches, so a cut-off download is never run.
  if curl -fsSL --retry 3 --max-time 120 -o "$tmp/$asset" "$url/$asset" &&
     curl -fsSL --retry 3 --max-time 60 -o "$tmp/SHA256SUMS" "$url/SHA256SUMS" &&
     (cd "$tmp" && grep " $asset\$" SHA256SUMS | sha256sum --check --status); then
    mkdir -p "$dir" && chmod +x "$tmp/$asset" && mv "$tmp/$asset" "$dir/$asset"
  else
    rm -rf "$tmp"; echo "session-start: keel $version could not be downloaded or did not match its checksum"; return 1
  fi
  rm -rf "$tmp"
}
install_keel || echo "session-start: keel is NOT installed, so the commit gate will skip its checks"

# npm ci, not npm install: it never rewrites the committed lockfile.
hashes=client/node_modules/.session-start.sha256
if ! sha256sum --check --status "$hashes" 2>/dev/null; then
  rm -f "$hashes"
  if (cd client && npm ci --no-audit --no-fund --loglevel=error); then
    sha256sum client/package.json client/package-lock.json > "$hashes"
  else
    echo "session-start: npm ci failed in client, so the client tests cannot run yet"
  fi
fi
exit 0
