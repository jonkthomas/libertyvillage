import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const root = path.resolve(new URL('../..', import.meta.url).pathname);
const owned = path.join(root, 'ops/exedev-runner');
const launcher = fs.readFileSync(path.join(owned, 'launcher.sh'), 'utf8');

function world(t) {
  const scratch = path.join(root, '.pi/scratch/lv-roundup-s4');
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'activation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'commands.jsonl');
  const env = { PATH: `${bin}:${process.env.PATH}`, LC_ALL: 'C', STUB_LOG: log };
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  return { dir, env, log, stub };
}

test('proposed timer uses existing Wed/Fri/Sun cadence, canonical production target and scheduled service', () => {
  const timer = fs.readFileSync(path.join(owned, 'lv-runner-weekly-roundup.timer'), 'utf8');
  assert.match(timer, /^OnCalendar=Wed,Fri,Sun \*-\*-\* 16:00:00 UTC$/m);
  assert.match(timer, /^Unit=lv-runner@weekly-roundup:production:scheduled.service$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.equal(spawnSync('bash', ['-n', path.join(owned, 'install.sh')]).status, 0);
  assert.equal(spawnSync('bash', ['-n', path.join(owned, 'launcher.sh')]).status, 0);
});

for (const enabled of [false, true]) test(`installer preserves prior roundup enabled=${enabled}; never enables or starts a timer`, (t) => {
  const w = world(t);
  fs.mkdirSync(path.join(w.dir, 'sudoers.d'));
  for (const name of ['launcher.sh', 'runner.mjs', 'generator_diag.py', 'lv-runner@.service', 'lv-runner-weekly-roundup.timer'])
    fs.copyFileSync(path.join(owned, name), path.join(w.dir, name));
  for (const name of ['install', 'ln', 'chmod', 'visudo'])
    w.stub(name, `printf '%s' '${name}' >> "$STUB_LOG"\nprintf ' %s' "$@" >> "$STUB_LOG"\nprintf '\\n' >> "$STUB_LOG"`);
  w.stub('systemctl', `printf 'systemctl' >> "$STUB_LOG"\nprintf ' %s' "$@" >> "$STUB_LOG"\nprintf '\\n' >> "$STUB_LOG"\nif [[ "$1" == is-enabled ]]; then exit ${enabled ? 0 : 1}; fi`);
  w.stub('node', 'if [[ "$1" == --version ]]; then echo v22.23.2; fi');
  w.stub('id', 'exit 0');
  const script = fs.readFileSync(path.join(owned, 'install.sh'), 'utf8')
    .replace('[[ $EUID == 0 ]]', '[[ 1 == 1 ]]').replaceAll('/etc/sudoers.d', path.join(w.dir, 'sudoers.d'));
  const copy = path.join(w.dir, 'install.sh');
  fs.writeFileSync(copy, script);
  const run = spawnSync('bash', [copy], { env: w.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const log = fs.readFileSync(w.log, 'utf8');
  assert.match(log, /install .*lv-runner-weekly-roundup\.timer \/etc\/systemd\/system\//);
  assert.match(log, /systemctl daemon-reload/);
  assert.match(log, /systemctl is-enabled --quiet lv-runner-weekly-roundup\.timer/);
  if (enabled) assert.doesNotMatch(log, /systemctl disable --now lv-runner-weekly-roundup\.timer/);
  else assert.match(log, /systemctl disable --now lv-runner-weekly-roundup\.timer/);
  assert.doesNotMatch(log, /systemctl (?:enable|start|restart)/);
});

test('both service and on-demand launch paths still refuse production roundup before requests or systemctl', (t) => {
  const w = world(t);
  const script = launcher.replace('[[ $EUID == 0 && $# == 1 ]]', '[[ $# == 1 ]]')
    .replace("if (( EUID != 0 )); then echo 'lv-runner requires root' >&2; exit 1; fi", ':');
  for (const [name, args] of [
    ['lv-runner-service', ['weekly-roundup:production:scheduled']],
    ['lv-runner', ['run', 'weekly-roundup', '--target', 'production', '--production-approved']],
  ]) {
    const copy = path.join(w.dir, name);
    fs.writeFileSync(copy, script);
    const run = spawnSync('bash', [copy, ...args], { env: w.env, encoding: 'utf8' });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /weekly-roundup is staging-only/);
  }
  assert.equal(fs.existsSync(w.log), false);
});

test('staging roundup refuses a target env file bound to production before worker launch', (t) => {
  const w = world(t), etc = path.join(w.dir, 'runner');
  fs.writeFileSync(`${etc}.env`, '# empty common env\n', { mode: 0o600 });
  fs.writeFileSync(`${etc}-staging.env`, 'CONTENT_TARGET=production\n', { mode: 0o600 });
  w.stub('stat', 'if [[ "$2" == %a ]]; then echo 600; else echo 0; fi');
  const copy = path.join(w.dir, 'lv-runner-service');
  fs.writeFileSync(copy, launcher.replace('[[ $EUID == 0 && $# == 1 ]]', '[[ $# == 1 ]]')
    .replaceAll('/etc/lv-runner', etc));
  const run = spawnSync('bash', [copy, 'weekly-roundup:staging:scheduled'], { env: w.env, encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /roundup target env mismatch/);
});
