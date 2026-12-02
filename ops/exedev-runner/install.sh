#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
unit_plan() {
  local roundup_enabled=false
  # Read before replacing units. Preserve an explicit prior activation; a new
  # or disabled timer remains off. --plan shows the safe first-install path.
  if [[ "${1:-}" != print_command ]] && systemctl is-enabled --quiet lv-runner-weekly-roundup.timer; then roundup_enabled=true; fi
  for file in "$root"/*.timer "$root/lv-runner@.service"; do "$@" install -m 0644 -o root -g root "$file" /etc/systemd/system/; done
  "$@" systemctl daemon-reload
  "$@" systemctl disable --now lv-runner-seo-improvements.timer
  "$@" systemctl disable --now lv-runner-weekly-blog-prepare.timer
  if [[ "$roundup_enabled" != true ]]; then "$@" systemctl disable --now lv-runner-weekly-roundup.timer; fi
}
print_command() { printf '%q ' "$@"; printf '\n'; }
if [[ "${1:-}" == --plan && $# == 1 ]]; then unit_plan print_command; exit 0; fi
[[ $# == 0 ]] || { echo 'usage: install.sh [--plan]' >&2; exit 2; }
[[ $EUID == 0 ]] || { echo 'run as root' >&2; exit 1; }
[[ "$(node --version)" == v22.23.2 ]] || { echo 'Node v22.23.2 required' >&2; exit 1; }
bash -n "$root/launcher.sh"
node --check "$root/runner.mjs"
for module in runner-alert-contract incidents stage-receipts; do node --check "$root/../weekly-digest/lib/$module.mjs"; done
python3 -c 'import pathlib,sys; compile(pathlib.Path(sys.argv[1]).read_text(), sys.argv[1], "exec")' "$root/generator_diag.py"
id lv-runner >/dev/null 2>&1 || useradd --system --home /var/lib/lv-runner --shell /usr/sbin/nologin lv-runner
id lv-generator >/dev/null 2>&1 || useradd --system --home /var/cache/lv-generator --shell /usr/sbin/nologin lv-generator
install -d -m 0711 -o lv-runner -g lv-runner /var/lib/lv-runner /var/lib/lv-runner/scratch
install -d -m 0700 -o lv-runner -g lv-runner /var/lib/lv-runner/requests /var/lib/lv-runner/generator-requests /var/log/lv-runner
install -d -m 0700 -o lv-generator -g lv-generator /var/cache/lv-generator
install -d -m 0700 -o root -g root /var/log/lv-generator
install -d -m 0750 -o lv-runner -g lv-runner /srv/lv-runner
install -d -m 0755 /opt/lv-runner/chromium
install -d -m 0755 /usr/local/libexec /usr/local/bin
install -m 0755 -o root -g root "$root/launcher.sh" /usr/local/libexec/lv-runner-launcher
install -m 0644 -o root -g root "$root/runner.mjs" /usr/local/libexec/lv-runner-runner.mjs
install -d -m 0755 /usr/local/libexec/lv-runner-alerts
for module in runner-alert-contract incidents stage-receipts; do
  install -m 0644 -o root -g root "$root/../weekly-digest/lib/$module.mjs" "/usr/local/libexec/lv-runner-alerts/$module.mjs"
done
install -m 0644 -o root -g root "$root/generator_diag.py" /usr/local/libexec/generator_diag.py
ln -sfn /usr/local/libexec/lv-runner-launcher /usr/local/bin/lv-runner
ln -sfn /usr/local/libexec/lv-runner-launcher /usr/local/libexec/lv-runner-service
ln -sfn /usr/local/libexec/lv-runner-launcher /usr/local/libexec/lv-runner-generator
install -d -m 0750 /etc/sudoers.d
printf '%s\n' 'lv-runner ALL=(root) NOPASSWD: /usr/local/libexec/lv-runner-generator *' > /etc/sudoers.d/lv-runner-generator
chmod 0440 /etc/sudoers.d/lv-runner-generator
visudo -cf /etc/sudoers.d/lv-runner-generator
# The refresh loop (seo-improvements job) stays off on every reinstall until its
# staging proof is accepted (#182, docs/runbooks/refresh-loop.md); go-live enables it by hand.
unit_plan command
echo 'Held preparation timer disabled. Activate only after migration 0010, reviewed runner/CLI, target-bound LV_HELD_PREPARE_ENABLED=1 and separate rollout approval.'
# Install code only; roundup needs the coordinated mode/launcher/runner/source
# boundary and approved provider budget before any separately authorized enable.
echo 'Installed runner. Refresh (SEO) disabled; roundup enable state preserved, new timers disabled pending activation acceptance.'
