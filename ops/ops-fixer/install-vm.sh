#!/usr/bin/env bash
# Install the LV ops fixer on the lv-content-runner VM. Run AS ROOT ON THE VM.
# Idempotent. Installs code + units only: it NEVER enables or starts the timer
# (the parent turns it on after a dry run: see ops/ops-fixer/README.md).
#   bash ops/ops-fixer/install-vm.sh               # full install (root)
#   bash ops/ops-fixer/install-vm.sh --code-only D  # code tree only, into D (tests)
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"   # repo ops/ (or a copy of it)
DEST=/opt/lv-ops-fixer
code_only=false
if [[ "${1:-}" == --code-only ]]; then code_only=true; DEST=${2:?destination required}; fi
[[ $code_only == true || $EUID == 0 ]] || { echo 'run as root' >&2; exit 1; }
if [[ $code_only == false ]]; then
  NOTIFIER_ENV=/etc/lv-ops-fixer-notifier.env
  [[ -f "$NOTIFIER_ENV" && ! -L "$NOTIFIER_ENV" ]] \
    || { echo 'FATAL: provision /etc/lv-ops-fixer-notifier.env with SLACK_WEBHOOK_URL first' >&2; exit 1; }
  [[ $(stat -c %u "$NOTIFIER_ENV") == 0 && $(stat -c %g "$NOTIFIER_ENV") == 0 && $(stat -c %a "$NOTIFIER_ENV") == 600 ]] \
    || { echo 'FATAL: fixer notifier env must be root:root 0600' >&2; exit 1; }
  node --input-type=module - "$NOTIFIER_ENV" <<'JS'
import fs from 'node:fs';
try {
  const line = fs.readFileSync(process.argv[2], 'utf8').split('\n').find((line) => line.startsWith('SLACK_WEBHOOK_URL='));
  const raw = line?.slice('SLACK_WEBHOOK_URL='.length).trim().replace(/^(['"])(.*)\1$/, '$2');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
} catch {
  console.error('FATAL: fixer notifier credential missing or invalid: SLACK_WEBHOOK_URL');
  process.exit(1);
}
JS
fi
# Copy every module the fixer imports (static closure), not a hand-kept list.
files=$(node "$SRC/ops-fixer/closure.mjs")
[[ -n "$files" ]] || { echo 'empty module closure' >&2; exit 1; }
# Validate the complete source closure and read-only plan before changing the
# installed code or units. A failed preflight leaves the current install intact.
while IFS= read -r rel; do
  node --check "$SRC/$rel"
done <<< "$files"
if [[ $code_only == false ]]; then
  node "$SRC/ops-fixer/fixer.mjs" >/dev/null
fi
while IFS= read -r rel; do
  install -d -m 0755 "$DEST/$(dirname "$rel")"
  install -m 0644 "$SRC/$rel" "$DEST/$rel"
done <<< "$files"
[[ $code_only == true ]] && { echo "installed code into $DEST"; exit 0; }
install -d -m 0750 -o root -g lv-runner /var/lib/lv-ops-fixer
node "$DEST/ops-fixer/fixer.mjs" --baseline
install -m 0644 "$SRC/ops-fixer/systemd/lv-ops-fixer.service" "$SRC/ops-fixer/systemd/lv-ops-fixer.timer" /etc/systemd/system/
systemctl daemon-reload
echo "installed. Dry run: node $DEST/ops-fixer/fixer.mjs"
echo "timer state unchanged: $(systemctl is-enabled lv-ops-fixer.timer 2>&1 || true)"
