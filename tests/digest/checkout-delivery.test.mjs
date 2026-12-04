import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fetchWeeklyOutputOnVm } from '../../ops/weekly-digest/lib/fetchers.mjs';
import { buildModel, slackMessage } from '../../ops/weekly-digest/lib/digest.mjs';
import { deliverIncident, incidentKey, readState } from '../../ops/weekly-digest/lib/incidents.mjs';

function fixture() {
  const root = path.resolve('.pi/scratch/s2-alerts/tests');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'checkout-delivery-'));
}
const evidence = { target: 'production', weekStart: '2026-11-23', observer: 'available',
  contentCount: 0, newsCount: 0, content: [], news: [] };

// Run the real remote shell locally, with account paths and OS commands replaced.
// The fake clock starts four seconds into Monday's EST checkout window.
function checkoutFixture({ lock = true, readyAt = 600_000 } = {}) {
  const root = fixture(), lockFile = path.join(root, 'global.lock'), envFile = path.join(root, 'runner.env');
  fs.writeFileSync(envFile, '');
  if (lock) fs.writeFileSync(lockFile, '');
  let elapsed = 0, calls = 0;
  const waits = [], logs = [];
  return { waits, logs, calls: () => calls,
    options: { sleep: async ms => { waits.push(ms); elapsed += ms; }, log: message => logs.push(message) },
    execute: async (script, options) => {
      calls++;
      assert.equal(options.asRoot, true);
      const prelude = `flock() { [ "$*" = '-s -n 9' ] && [ -e /dev/fd/9 ] && [ ${elapsed} -ge ${readyAt} ]; }\n` +
        `node() { if [ ${elapsed} -lt ${readyAt} ]; then return 1; fi; printf '%s\\n' '${JSON.stringify(evidence)}'; }\n`;
      const local = script.replaceAll('/run/lv-runner/global.lock', lockFile)
        .replaceAll('/srv/lv-runner/repo', root)
        .replaceAll('/etc/lv-runner.env', envFile).replaceAll('/etc/lv-runner-production.env', envFile);
      const run = spawnSync('bash', ['-c', prelude + local], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout;
    } };
}

test('EST Monday checkout busy twice then releases: locked evidence read restores the digest headline', async () => {
  const f = checkoutFixture();
  const output = await fetchWeeklyOutputOnVm({ weekStart: evidence.weekStart }, f.execute, f.options);
  assert.deepEqual(output, evidence);
  assert.equal(f.calls(), 3);
  assert.deepEqual(f.waits, [300_000, 300_000]);
  assert.match(f.logs.join('\n'), /attempt 1\/3: checkout-busy/);
  assert.match(f.logs.join('\n'), /attempt 3\/3: complete/);
  const model = buildModel({ generatedAt: '2026-11-30T13:00:05Z', window: { from: '2026-11-23T13:00:05Z', to: '2026-11-30T13:00:05Z' }, runs: [], output });
  assert.equal(slackMessage(model).split('\n')[0], 'ISO week 48: blog 0/2, news 0');
});

test('without a runner lock, an incomplete checkout retries after the window; busy reads stay bounded', async () => {
  const missing = checkoutFixture({ lock: false, readyAt: 300_000 });
  assert.deepEqual(await fetchWeeklyOutputOnVm({ weekStart: evidence.weekStart }, missing.execute, missing.options), evidence);
  assert.deepEqual(missing.waits, [300_000]);
  assert.match(missing.logs.join('\n'), /checkout-unavailable/);
  const busy = checkoutFixture({ readyAt: 900_000 });
  await assert.rejects(fetchWeeklyOutputOnVm({ weekStart: evidence.weekStart }, busy.execute, busy.options), /weekly output evidence unavailable/);
  assert.equal(busy.calls(), 3);
  assert.deepEqual(busy.waits, [300_000, 300_000]);
});

const incident = { target: 'production', job: 'news', slot: '2026-12-02', stage: 'terminal', code: 'technical-failure' };
test('DNS, refused and offline connection failures persist unsent and can deliver once on the next sweep', async () => {
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT']) {
    const stateFile = path.join(fixture(), 'incidents.json');
    const args = { incident, stateFile, webhook: 'http://127.0.0.1:1' };
    const failed = await deliverIncident({ ...args, send: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code }) }); } });
    assert.equal(failed.status, 'unsent', code);
    assert.equal(readState(stateFile).incidents[incidentKey(incident)].status, 'unsent', code);
    let sends = 0;
    const recovered = { ...args, send: async () => { sends++; return { ok: true }; } };
    assert.equal((await deliverIncident(recovered)).status, 'sent', code);
    assert.equal((await deliverIncident(recovered)).status, 'already-sent', code);
    assert.equal(sends, 1, code);
  }
});

test('real refused local connection retries through a live receiver; ambiguous sends never retry', async t => {
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { messages++; res.end('ok'); }); });
  let messages = 0;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const refused = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  const args = { incident, stateFile: path.join(fixture(), 'incidents.json'), webhook: refused };
  assert.equal((await deliverIncident(args)).status, 'unsent');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const recovered = { ...args, webhook: `http://127.0.0.1:${server.address().port}` };
  assert.equal((await deliverIncident(recovered)).status, 'sent');
  assert.equal((await deliverIncident(recovered)).status, 'already-sent');
  assert.equal(messages, 1);
  for (const failure of [new DOMException('timed out', 'TimeoutError'), Object.assign(new Error(), { code: 'ECONNRESET' }), { status: 503, ok: false }]) {
    let sends = 0, fallbacks = 0;
    const uncertain = { ...args, stateFile: path.join(fixture(), 'incidents.json'),
      hermes: async () => { fallbacks++; return { messageId: 'fallback' }; },
      send: async () => { sends++; if (failure instanceof Error) throw failure; return failure; } };
    assert.equal((await deliverIncident(uncertain)).status, 'unknown');
    assert.equal((await deliverIncident(uncertain)).status, 'unknown');
    assert.equal(sends, 1);
    assert.equal(fallbacks, 0);
  }
});
