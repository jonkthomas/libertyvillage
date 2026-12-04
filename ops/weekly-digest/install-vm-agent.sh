#!/usr/bin/env bash
# Install the LV digest fix-it agent on the lv-content-runner VM. Run AS ROOT
# ON THE VM (the Mac-side helper pipes it over ssh):
#   bash ops/weekly-digest/install-vm-agent.sh
# Safe by construction: touches ONLY lv-digest assets — never lv-runner units,
# the hold file, or /etc/lv-runner*.env. Idempotent (re-run to update code).
set -euo pipefail

USER_NAME=lv-digest
PUBLISHER=lv-digest-publisher
NOTIFIER=lv-digest-notifier
HOME_DIR=/var/lib/lv-digest
AGENT_DIR=/opt/lv-digest-agent
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"   # repo ops/weekly-digest (or a copy of it)

# Fail before changing units/users if the independent notification route is absent.
# The operator provisions this file separately; never copy runner envs into it.
NOTIFIER_ENV=/etc/lv-digest-notifier.env
[[ $EUID == 0 ]] || { echo 'run as root' >&2; exit 1; }
[[ -f "$NOTIFIER_ENV" && ! -L "$NOTIFIER_ENV" ]] \
  || { echo 'FATAL: provision /etc/lv-digest-notifier.env with SLACK_WEBHOOK_URL first' >&2; exit 1; }
[[ $(stat -c %u "$NOTIFIER_ENV") == 0 && $(stat -c %g "$NOTIFIER_ENV") == 0 && $(stat -c %a "$NOTIFIER_ENV") == 600 ]] \
  || { echo 'FATAL: notifier env must be root:root 0600' >&2; exit 1; }
grep -q '^SLACK_WEBHOOK_URL=.' "$NOTIFIER_ENV" \
  || { echo 'FATAL: notifier credential missing: SLACK_WEBHOOK_URL' >&2; exit 1; }
node --input-type=module - "$NOTIFIER_ENV" <<'JS'
import fs from 'node:fs';
try {
  const line = fs.readFileSync(process.argv[2], 'utf8').split('\n').find((line) => line.startsWith('SLACK_WEBHOOK_URL='));
  const raw = line?.slice('SLACK_WEBHOOK_URL='.length).trim().replace(/^(['"])(.*)\1$/, '$2');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
} catch {
  console.error('FATAL: invalid notifier SLACK_WEBHOOK_URL configuration');
  process.exit(1);
}
JS

# 1. Dedicated non-root user (no sudo, cannot read /etc/lv-runner*.env: root:root 0600).
if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$HOME_DIR" --shell /bin/bash "$USER_NAME"
  echo "created user $USER_NAME"
fi
if ! id "$PUBLISHER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /var/lib/lv-digest-publisher --shell /usr/sbin/nologin "$PUBLISHER"
fi
if ! id "$NOTIFIER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /var/lib/lv-digest-notifier --shell /usr/sbin/nologin "$NOTIFIER"
fi
# Stop only this agent's old unit before removing its legacy auth/cache. This
# also kills any model descendants before the isolated publisher can run.
systemctl stop lv-digest-agent.service lv-digest-publisher.service 2>/dev/null || true

# 2. pi config: reuse the VM's existing pi install + exe-dev provider config.
# Copy ONLY the agent state (auth/model selection/extensions) — never session
# history — and refresh it on every install so rotated auth propagates.
mkdir -p "$HOME_DIR/.pi/agent"
for f in auth.json models-store.json settings.json AGENTS.md; do
  [ -f "/home/exedev/.pi/$f" ] && install -m 0644 -o "$USER_NAME" -g "$USER_NAME" "/home/exedev/.pi/$f" "$HOME_DIR/.pi/$f" || true
done
if [ -d /home/exedev/.pi/agent ]; then
  mkdir -p "$HOME_DIR/.pi/agent"
  for f in auth.json models-store.json settings.json; do
    [ -f "/home/exedev/.pi/agent/$f" ] && install -m 0644 -o "$USER_NAME" -g "$USER_NAME" "/home/exedev/.pi/agent/$f" "$HOME_DIR/.pi/agent/$f" || true
  done
  [ -d /home/exedev/.pi/agent/extensions ] && cp -r /home/exedev/.pi/agent/extensions "$HOME_DIR/.pi/agent/" || true
fi
# Remove legacy same-uid GitHub auth, scratch clone, logs and full private input.
# A fresh sanitized digest must arrive from the updated Mac installer.
rm -rf "$HOME_DIR/.config/gh" "$HOME_DIR/.git-credentials" "$HOME_DIR/.gitconfig" "$HOME_DIR/.netrc" "$HOME_DIR/repo" "$HOME_DIR/agent-logs" "$HOME_DIR/outbox"
rm -f "$HOME_DIR/lv-digest-latest.json" "$HOME_DIR/agent.log"
mkdir -p "$HOME_DIR/outbox"
chown -R "$USER_NAME:$USER_NAME" "$HOME_DIR"
chmod 710 "$HOME_DIR"
chmod 750 "$HOME_DIR/outbox"
install -d -m 0700 -o "$PUBLISHER" -g "$PUBLISHER" /var/lib/lv-digest-publisher
install -d -m 0700 -o "$NOTIFIER" -g "$NOTIFIER" /var/lib/lv-digest-notifier

# 3. pi runtime: /usr/local/bin/pi symlinks into exedev's 0700 home. Install a
# root-owned copy the lv-digest user can execute, plus the theme assets pi
# resolves beside its binary (refreshed every install so upgrades propagate).
install -m 0755 /home/exedev/.local/bin/pi /usr/local/libexec/lv-digest-pi
install -d -m 0755 /usr/local/libexec/theme
install -m 0644 /home/exedev/.local/pi/theme/dark.json /home/exedev/.local/pi/theme/light.json /usr/local/libexec/theme/

# 4. Agent code (root-owned, world-readable: the service reads it, never writes).
install -m 0755 -d "$AGENT_DIR/agent" "$AGENT_DIR/lib"
install -m 0644 "$SRC_DIR/agent/agent.mjs" "$SRC_DIR/agent/publisher.mjs" "$SRC_DIR/agent/failure-notifier.mjs" "$AGENT_DIR/agent/"
install -m 0644 "$SRC_DIR/lib/agent-input.mjs" "$SRC_DIR/lib/incidents.mjs" "$SRC_DIR/lib/stage-receipts.mjs" "$AGENT_DIR/lib/"
rm -f "$AGENT_DIR/agent.mjs"

# 5. systemd unit + timer (Monday 09:00 America/Toronto, after the 08:00 digest).
install -m 0644 "$SRC_DIR/systemd/lv-digest-agent.service" /etc/systemd/system/
install -m 0644 "$SRC_DIR/systemd/lv-digest-publisher.service" /etc/systemd/system/
install -m 0644 "$SRC_DIR/systemd/lv-digest-agent.timer" /etc/systemd/system/
install -m 0644 "$SRC_DIR/systemd/lv-digest-failure@.service" /etc/systemd/system/
systemctl daemon-reload

# 6. Verify isolation: the agent user must NOT read runner secrets.
if [ -e /etc/lv-digest-publisher.token ]; then
  chown root:root /etc/lv-digest-publisher.token
  chmod 0600 /etc/lv-digest-publisher.token
fi
for envf in /etc/lv-runner.env /etc/lv-runner-staging.env /etc/lv-runner-production.env /etc/lv-digest-agent.env /etc/lv-digest-publisher.token /etc/lv-digest-notifier.env; do
  if sudo -u "$USER_NAME" test -r "$envf" 2>/dev/null; then
    echo "FATAL: $USER_NAME can read $envf" >&2
    exit 1
  fi
done
for envf in /etc/lv-runner.env /etc/lv-runner-staging.env /etc/lv-runner-production.env /etc/lv-digest-publisher.token; do
  if sudo -u "$NOTIFIER" test -r "$envf" 2>/dev/null; then
    echo "FATAL: $NOTIFIER can read a runner/publisher credential" >&2
    exit 1
  fi
done
systemctl enable --now lv-digest-agent.timer
echo "isolation OK: $USER_NAME cannot read the root-only runner env files"
systemctl list-timers lv-digest-agent.timer --no-pager | head -3
echo "installed. Dry-run: sudo -u $USER_NAME node $AGENT_DIR/agent/agent.mjs --dry-run"
echo "Reinstall the Mac digest and send fresh sanitized input before the next run."
echo "Install a repo-only PAT as RAW token text in /etc/lv-digest-publisher.token"
echo "(root:root 0600): Issues Read+Write ONLY; read-only Metadata is implicit."
echo "No Contents or Pull requests permissions. Publisher creates issues only;"
echo "optional patches are issue text for a human to review and apply."
echo "Only the separate publisher loads it. NEVER put GH_TOKEN in the model env."
echo "Revoke the old agent PAT and remove /etc/lv-digest-agent.env after migration."
