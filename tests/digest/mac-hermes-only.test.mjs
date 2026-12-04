import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { incidentKey, readState } from '../../ops/weekly-digest/lib/incidents.mjs';

const START = '2026-12-01T12:00:00.000Z';
const NOW = '2026-12-02T15:00:00.000Z';
const sourceDir = path.resolve('ops/weekly-digest');

function fixture(route = 'LV_MAC_HERMES_FALLBACK=1\n') {
  const root = path.resolve('.pi/scratch/hermes-only/tests');
  fs.mkdirSync(root, { recursive: true });
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const install = path.join(home, '.local/share/lv-weekly-digest');
  const bin = path.join(home, '.local/bin');
  const agents = path.join(home, 'Library/LaunchAgents');
  fs.mkdirSync(install, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(path.join(home, '.hermes/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(home, '.hermes/node/bin/node'));
  if (route !== null) fs.writeFileSync(path.join(install, 'mac-notifier.env'), route, { mode: 0o600 });
  // All launched processes get a fake account home and no inherited credentials.
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, LC_ALL: 'C', LANG: 'C' };
  const command = (file, args) => spawnSync(file, args, { env, encoding: 'utf8', timeout: 10_000 });
  fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/launchctl.log"\n', { mode: 0o700 });
  // Real Hermes is never invoked; capture argv/stdin and acknowledge only here.
  fs.writeFileSync(path.join(bin, 'hermes'), `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const home = process.env.HOME;
const callsFile = path.join(home, 'hermes.jsonl');
const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\\n').length : 0;
const text = fs.readFileSync(0, 'utf8');
fs.appendFileSync(callsFile, JSON.stringify({ args: process.argv.slice(2), text }) + '\\n');
const fail = fs.existsSync(path.join(home, 'fail-all')) || (calls === 0 && fs.existsSync(path.join(home, 'fail-first')));
console.log(JSON.stringify(fail ? { success: true } : { success: true, message_id: 'fixture-' + (calls + 1) }));
`, { mode: 0o700 });
  const calls = () => fs.existsSync(path.join(home, 'hermes.jsonl'))
    ? fs.readFileSync(path.join(home, 'hermes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { home, install, agents, bin, env, command, calls };
}

function tree(root) {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? tree(file) : [{ file, body: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode }];
  });
}

function assertHermes(call) {
  assert.deepEqual(call.args, ['--profile', 'ofia', 'send', '-t', 'slack:C0B6HEAHZT4', '--json']);
}

test('installer accepts Hermes-only and webhook routes in an isolated HOME', async t => {
  for (const route of ['LV_MAC_HERMES_FALLBACK=1\n', 'LV_MAC_SLACK_WEBHOOK_URL=https://example.invalid/fixture\nLV_MAC_HERMES_FALLBACK=0\n']) {
    await t.test(route.split('\n')[0], () => {
      const f = fixture(route);
      const result = f.command('bash', [path.join(sourceDir, 'install-mac.sh')]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /installed; next fire:/);
      assert.equal(fs.readFileSync(path.join(f.install, 'run-digest.mjs'), 'utf8'), fs.readFileSync(path.join(sourceDir, 'run-digest.mjs'), 'utf8'));
      assert.ok(fs.existsSync(path.join(f.install, 'health-state/health.json')));
      const launchctl = fs.readFileSync(path.join(f.home, 'launchctl.log'), 'utf8');
      assert.equal(launchctl.split('\n').filter(line => line.startsWith('bootstrap ')).length, 2);
      assert.deepEqual(f.calls(), []);
    });
  }
});

test('installer refuses missing or non-exact Hermes flags before copying or launchctl', async t => {
  for (const route of [null, '', 'LV_MAC_HERMES_FALLBACK=0\n', 'LV_MAC_HERMES_FALLBACK=true\n', 'LV_MAC_HERMES_FALLBACK=01\n']) {
    await t.test(route === null ? 'missing file' : route.trim() || 'empty file', () => {
      const f = fixture(route);
      fs.writeFileSync(path.join(f.install, 'run-digest.mjs'), 'old installed code');
      fs.writeFileSync(path.join(f.agents, 'com.jonkthomas.lv-weekly-digest.plist'), 'old schedule');
      const before = [tree(f.install), tree(f.agents)];
      const result = f.command('bash', [path.join(sourceDir, 'install-mac.sh')]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /LV_MAC_SLACK_WEBHOOK_URL.*LV_MAC_HERMES_FALLBACK=1/);
      assert.deepEqual([tree(f.install), tree(f.agents)], before);
      assert.equal(fs.existsSync(path.join(f.home, 'launchctl.log')), false);
      assert.deepEqual(f.calls(), []);
    });
  }
});

test('Hermes-only does not bypass route URL or permissions validation', async t => {
  for (const invalid of ['webhook', 'permissions']) {
    await t.test(invalid, () => {
      const f = fixture(`LV_MAC_HERMES_FALLBACK=1\n${invalid === 'webhook' ? 'LV_MAC_SLACK_WEBHOOK_URL=http://example.invalid/fixture\n' : ''}`);
      if (invalid === 'permissions') fs.chmodSync(path.join(f.install, 'mac-notifier.env'), 0o644);
      const before = [tree(f.install), tree(f.agents)];
      const result = f.command('bash', [path.join(sourceDir, 'install-mac.sh')]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, invalid === 'webhook' ? /invalid Mac delivery route/ : /mode 0600/);
      assert.deepEqual([tree(f.install), tree(f.agents)], before);
      assert.equal(fs.existsSync(path.join(f.home, 'launchctl.log')), false);
    });
  }
});

function healthFixture() {
  const f = fixture();
  const snapshot = path.join(f.home, 'snapshot.json');
  fs.writeFileSync(snapshot, JSON.stringify({ snapshot: { version: 1, observedAt: NOW, held: false,
    jobs: [{ job: 'news', period: 'daily', mode: 'enabled' }], fixer: { lastUsefulAt: NOW }, stages: [], incidents: [] } }));
  const health = args => f.command(process.execPath, [path.join(sourceDir, 'run-health.mjs'), ...args]);
  assert.equal(health(['--baseline', '--date', START]).status, 0);
  return { ...f, health: () => health(['--date', NOW, '--snapshot', snapshot]) };
}

test('health CLI sends a Hermes-only incident once and retains its acknowledged receipt', () => {
  const f = healthFixture();
  for (const status of ['sent', 'already-sent']) {
    const result = f.health();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).deliveries, [{ job: 'news', stage: 'terminal', status }]);
    const receipts = Object.values(readState(path.join(f.install, 'health-state/incidents.json')).incidents);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].status, 'sent');
    if (status === 'sent') {
      assert.equal(receipts[0].route, 'hermes');
      assert.equal(receipts[0].messageId, 'fixture-1');
    }
  }
  assert.equal(f.calls().length, 1);
  assertHermes(f.calls()[0]);
  assert.match(f.calls()[0].text, /production\/news.*terminal-overdue/);
});

test('health CLI keeps an unacknowledged Hermes send unknown and nonzero without replay', () => {
  const f = healthFixture();
  fs.writeFileSync(path.join(f.home, 'fail-all'), '');
  for (let i = 0; i < 2; i++) {
    const result = f.health();
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).deliveries, [{ job: 'news', stage: 'terminal', status: 'unknown' }]);
  }
  assert.equal(f.calls().length, 1);
  assert.equal(Object.values(readState(path.join(f.install, 'health-state/incidents.json')).incidents)[0].status, 'unknown');
});

test('digest CLI sends its short secondary-failure incident over Hermes-only and deduplicates replay', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.home, 'fail-first'), '');
  // Reuse the existing offline CLI preload pattern: no real VM, GSC, sitemap or gh.
  const preload = path.join(f.home, 'offline.mjs');
  fs.writeFileSync(preload, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
cp.execFileSync = () => '[]';
syncBuiltinESMExports();
globalThis.fetch = async url => {
  if (url !== 'https://libertyvillage.co/sitemap.xml') throw new Error('unexpected offline fetch');
  return { ok: true, text: async () => '<urlset></urlset>' };
};
`);
  const incident = { target: 'production', job: 'digest-delivery', slot: '2026-12-02', stage: 'delivery' };
  for (let i = 0; i < 2; i++) {
    const result = f.command(process.execPath, ['--import', preload, path.join(sourceDir, 'run-digest.mjs'), '--no-push', '--date', NOW]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /slack unknown;/);
    const digest = readState(path.join(f.install, 'digest-delivery.json')).incidents[incidentKey(incident)];
    assert.equal(digest.status, 'unknown');
    const failure = readState(path.join(f.install, 'health-state/incidents.json')).incidents[incidentKey(incident)];
    assert.equal(failure.status, 'sent');
    if (i === 0) {
      assert.equal(failure.route, 'hermes');
      assert.equal(failure.messageId, 'fixture-2');
    }
  }
  const calls = f.calls();
  assert.equal(calls.length, 2);
  calls.forEach(assertHermes);
  assert.match(calls[0].text, /^ISO week/);
  assert.match(calls[1].text, /^Liberty Village: production\/digest-delivery.*delivery-failed/);
  assert.ok(calls[1].text.length < calls[0].text.length);
});
