#!/usr/bin/env bash
# Copies the web app into the Android bundle so the embedded server can serve it
# from http://127.0.0.1:<port>. Gradle wires this into preBuild (:app:syncWebAssets).
set -euo pipefail

# Gradle runs this task with `mobile/` as the working directory and the project
# root one level up; keep the resolution explicit so both invocations agree.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
DEST="$SCRIPT_DIR/../android/app/src/main/assets/web"

mkdir -p "$DEST"

copy() {
  local src="$1"
  local rel="${src#"$ROOT"/}"
  local target="$DEST/$rel"
  if [ -d "$src" ]; then
    mkdir -p "$target"
    rsync -a --delete "$src/" "$target/"
  elif [ -f "$src" ]; then
    # A previous buggy sync left a directory where the file belongs.
    [ -d "$target" ] && rm -rf "$target"
    mkdir -p "$(dirname "$target")"
    rsync -a "$src" "$target"
  else
    echo "skip (missing): $rel" >&2
  fi
}

copy "$ROOT/index.html"
copy "$ROOT/css"
copy "$ROOT/js"
copy "$ROOT/locales"
copy "$ROOT/assets"
copy "$ROOT/sequencer.html"
copy "$ROOT/favicon.ico"

echo "web assets synced to $DEST"
