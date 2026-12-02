#!/usr/bin/env bash
# Install/update the LV weekly digest LaunchAgent on this Mac (the one hosting
# the spec-deck tailnet server). Idempotent. Run from the repo:
#   bash ops/weekly-digest/install-mac.sh
#
# launchd cannot read ~/Desktop (TCC) and has no shell profile, so the job
# runs from a stable copy in ~/.local/share/lv-weekly-digest with the keys it
# needs in digest.env (0600, synced from the pi tool vault, never printed).
set -euo pipefail

PLIST_LABEL=com.jonkthomas.lv-weekly-digest
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="$HOME/.local/share/lv-weekly-digest"
VAULT="$HOME/Desktop/important-coding-projects/claude-config/secrets/pi-tool-vault.env"
NODE_BIN="$HOME/.hermes/node/bin/node"
MEMGUARD="$HOME/.pi/agent/bin/memguard"

[ -x "$NODE_BIN" ] || { echo "FATAL: node not found at $NODE_BIN" >&2; exit 1; }
[ -x "$MEMGUARD" ] || { echo 'FATAL: memguard missing' >&2; exit 1; }
# Independent Mac route, provisioned separately from the VM runner. Fail before
# changing either schedule; never copy a runner webhook by assumption.
"$NODE_BIN" --input-type=module - "$SRC_DIR" "$INSTALL_DIR/mac-notifier.env" <<'JS'
import { pathToFileURL } from 'node:url';
const {loadMacRoute}=await import(pathToFileURL(process.argv[2]+'/lib/mac-delivery.mjs'));
const route=loadMacRoute(process.argv[3]);
if (!route.LV_MAC_SLACK_WEBHOOK_URL) { console.error('FATAL: credential missing: LV_MAC_SLACK_WEBHOOK_URL in mac-notifier.env (0600); verify its destination before activation'); process.exit(1); }
JS

# 1. Stable, launchd-readable copy of the digest code (source of truth stays the repo).
mkdir -p "$INSTALL_DIR"
install -m 0644 "$SRC_DIR/run-digest.mjs" "$INSTALL_DIR/"
install -m 0644 "$SRC_DIR/run-health.mjs" "$INSTALL_DIR/"
mkdir -p "$INSTALL_DIR/lib"
cp -R "$SRC_DIR/lib/." "$INSTALL_DIR/lib/"

# 2. Keys for the launchd context: pull the needed names from the vault into a
#    0600 env file (values go file-to-file; they are never echoed).
touch "$INSTALL_DIR/digest.env"
chmod 600 "$INSTALL_DIR/digest.env"
if [ -r "$VAULT" ]; then
  python3 - "$INSTALL_DIR/digest.env" "$VAULT" <<'PY'
import sys
path, vault = sys.argv[1:]
keys = ('EXEDEV_API_KEY', 'TREG_TOKEN')
values = dict(line.split('=',1) for line in open(vault).read().splitlines() if '=' in line and line.split('=',1)[0] in keys)
lines = [line for line in open(path).read().splitlines() if line.split('=',1)[0] not in values]
lines += [key+'='+value for key,value in values.items()]
open(path,'w').write('\n'.join(lines)+'\n')
PY
  grep -q '^TREG_TOKEN=' "$INSTALL_DIR/digest.env" \
    || echo "note: TREG_TOKEN not in vault; GSC will use the VM read-only fallback until a treg token is added"
else
  echo "warning: vault unreadable from this shell; digest.env not synced"
fi
"$NODE_BIN" "$INSTALL_DIR/run-health.mjs" --baseline

# 3. Templated plist -> LaunchAgents.
for label in "$PLIST_LABEL" com.jonkthomas.lv-daily-health; do
sed -e "s|__NODE__|$NODE_BIN|g" -e "s|__MEMGUARD__|$MEMGUARD|g" -e "s|__INSTALL_DIR__|$INSTALL_DIR|g" -e "s|__HOME__|$HOME|g" \
  "$SRC_DIR/$label.plist" > "$HOME/Library/LaunchAgents/$label.plist"

# 4. (Re)load; bootstrap can hit a known race right after bootout — retry once.
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$label.plist" \
  || { sleep 1; launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$label.plist"; }
launchctl enable "gui/$(id -u)/$label"
done

echo "installed; next fire:"
launchctl print "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null | grep -E 'state|program =' || true
echo "manual test run: node $INSTALL_DIR/run-digest.mjs --dry-run"
