import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { editionAt, notifyFailure } from '../../ops/weekly-digest/agent/failure-notifier.mjs';

const read = (name) => fs.readFileSync(new URL(`../../ops/weekly-digest/${name}`, import.meta.url), 'utf8');
const fixture = () => {
  const root = path.resolve('.pi/scratch/s2-alerts');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'notifier-'));
};
const run = (args, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [new URL('../../ops/weekly-digest/agent/failure-notifier.mjs', import.meta.url).pathname, ...args], { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', (status) => resolve({ status, stdout, stderr }));
});

test('OnFailure routes both services to isolated notifier, retaining OnSuccess ordering', () => {
  const agent = read('systemd/lv-digest-agent.service');
  const pub = read('systemd/lv-digest-publisher.service');
  const notifier = read('systemd/lv-digest-failure@.service');
  assert.match(agent, /^OnSuccess=lv-digest-publisher.service$/m);
  assert.match(agent, /^OnFailure=lv-digest-failure@agent.service$/m);
  assert.match(pub, /^OnFailure=lv-digest-failure@publisher.service$/m);
  assert.match(pub, /^LoadCredential=github-token:\/etc\/lv-digest-publisher.token$/m);
  assert.doesNotMatch(pub, /^(?:Condition|Assert)PathExists=/m, 'pre-activation checks never enter failed state; missing LoadCredential must fail setup');
  assert.match(notifier, /^User=lv-digest-notifier$/m);
  assert.match(notifier, /^EnvironmentFile=\/etc\/lv-digest-notifier.env$/m);
  assert.match(notifier, /^ReadWritePaths=\/var\/lib\/lv-digest-notifier$/m);
  assert.doesNotMatch(notifier, /^LoadCredential=|^SupplementaryGroups=/m);
  for (const unit of [agent, pub]) {
    assert.match(unit, /^InaccessiblePaths=.*-\/etc\/lv-digest-notifier.env/m);
    assert.match(unit, /^UnsetEnvironment=.*SLACK_WEBHOOK_URL/m);
  }
  const installer = read('install-vm-agent.sh');
  assert.ok(installer.indexOf('notifier credential missing') < installer.indexOf('useradd'));
  for (const file of ['failure-notifier.mjs', 'incidents.mjs', 'stage-receipts.mjs', 'lv-digest-failure@.service']) assert.ok(installer.includes(file), file);
  assert.match(installer, /stat -c %a.*== 600/);
});

test('OnFailure command delivers once to a LOCAL receiver and persists a matching pre-exec receipt', async (t) => {
  const stateDir = fixture(), received = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body));
    response.writeHead(200); response.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = { ...process.env, SLACK_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/local-notifier` };
  const args = ['agent', '--state-dir', stateDir];
  const first = await run(args, env), replay = await run(args, env);
  assert.equal(first.status, 0, first.stderr); assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(first.stdout).status, 'sent');
  assert.equal(JSON.parse(replay.stdout).status, 'already-sent');
  assert.equal(received.length, 1);
  assert.match(received[0].text, /production\/digest-agent/);
  const receipt = JSON.parse(fs.readFileSync(path.join(stateDir, 'receipts.jsonl'), 'utf8').trim().split('\n')[0]);
  assert.equal(receipt.stage, 'agent'); assert.equal(receipt.status, 'failure');
  assert.equal(receipt.code, 'agent-failed'); assert.equal(receipt.slot, editionAt(receipt.at));
});

test('missing notifier route persists unsent incident and command exits nonzero', async () => {
  const stateDir = fixture();
  const result = await run(['publisher', '--state-dir', stateDir], { ...process.env, SLACK_WEBHOOK_URL: '' });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).status, 'unsent');
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'incidents.json'), 'utf8'));
  assert.equal(Object.values(state.incidents)[0].status, 'unsent');
  assert.equal(Object.values(state.incidents)[0].stage, 'publisher');
});

test('notifier rejects an arbitrary unit before recording or sending', async () => {
  let sends = 0;
  await assert.rejects(notifyFailure('runner-production', { stateDir: fixture(), deliver: () => { sends++; } }), /unsupported/);
  assert.equal(sends, 0);
  assert.equal(editionAt('2027-01-01T23:59:59Z'), '2026-W53');
});
