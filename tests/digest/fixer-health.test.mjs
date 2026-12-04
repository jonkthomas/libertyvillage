import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { initializeFixer, notifyFixer, readRuns, runSweep } from '../../ops/ops-fixer/fixer.mjs';

const HOUR = 3600_000;
const BASE = '2026-11-20T00:00:00.000Z';
const NOW = '2026-12-02T00:00:00.000Z';
const fixture = () => {
  const root = path.resolve('.pi/scratch/s2-alerts'); fs.mkdirSync(root, { recursive: true });
  const stateDir = fs.mkdtempSync(path.join(root, 'fixer-'));
  initializeFixer(stateDir, BASE);
  return stateDir;
};
const news = (at, extra = {}) => ({ file: `news-production-${at.replaceAll(/[^0-9]/g, '')}.jsonl`, job: 'news', target: 'production',
  slot: at.replaceAll(/[^0-9]/g, ''), startedAt: at, endedAt: at, outcome: 'success', reason: 'no_eligible_candidate', ...extra });
const dependencies = ({ now = NOW, runs = [], enabled = ['news'], history = [], held = false, busy = false } = {}) => ({
  now: () => now, runs: () => runs, history: () => history, enabledJobs: () => enabled,
  held: () => held, busy: () => busy, start: () => { throw new Error('this fixture must never start a recovery'); },
});
async function receiver(t) {
  const messages = [];
  const server = http.createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    messages.push(JSON.parse(raw)); response.writeHead(200); response.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  return { messages, webhook: `http://127.0.0.1:${server.address().port}/fixer` };
}

test('fixer reads >3-day weekly coverage and crosses eight days only after its terminal deadline', async (t) => {
  const stateDir = fixture(), { webhook, messages } = await receiver(t);
  const logs = path.join(stateDir, 'logs'); fs.mkdirSync(logs);
  const terminal = '2026-11-24T00:01:00.000Z';
  const file = path.join(logs, 'weekly-blog-production-weekly-slot.jsonl');
  fs.writeFileSync(file, JSON.stringify({ at: terminal, event: 'start', job: 'weekly-blog', target: 'production', slot: 'weekly-slot' }) + '\n'
    + JSON.stringify({ at: terminal, event: 'success' }) + '\n');
  fs.utimesSync(file, new Date(terminal), new Date(terminal));
  const runs = readRuns(logs, NOW);
  assert.equal(runs.length, 1, 'default 10-day window must retain last weekly terminal');
  const first = await runSweep({ apply: true, stateDir, webhook, deps: dependencies({ runs, enabled: ['weekly-blog'] }) });
  assert.equal(first.notifications.ok, true); assert.equal(messages.length, 0);
  const later = await runSweep({ apply: true, stateDir, webhook,
    deps: dependencies({ now: '2026-12-02T00:02:00.000Z', runs, enabled: ['weekly-blog'] }) });
  assert.equal(later.notifications.ok, true); assert.equal(messages.length, 1);
});

test('daily >26h incident sends once, remains stable on replay, and recovers after a terminal', async (t) => {
  const stateDir = fixture(), { webhook, messages } = await receiver(t);
  const old = news('2026-11-30T22:00:00.000Z');
  const sweep = (now, runs) => runSweep({ apply: true, stateDir, webhook, deps: dependencies({ now, runs }) });
  await sweep('2026-12-01T23:59:00.000Z', [old]); assert.equal(messages.length, 0);
  await sweep('2026-12-02T00:01:00.000Z', [old]); assert.equal(messages.length, 1);
  await sweep('2026-12-02T03:50:00.000Z', [old]); assert.equal(messages.length, 1);
  await sweep('2026-12-02T04:00:00.000Z', [old, news('2026-12-02T04:00:00.000Z')]);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'incidents.json')));
  assert.ok(Object.values(state.incidents).some((r) => r.status === 'sent' && r.closedAt));
  await sweep('2026-12-03T06:01:00.000Z', [news('2026-12-02T04:00:00.000Z')]); assert.equal(messages.length, 2);
});

test('baseline prevents a retroactive flood; disabled/backfill/hold remain explicitly labeled', async (t) => {
  const stateDir = fixture(), { webhook, messages } = await receiver(t);
  const recent = fs.mkdtempSync(path.join(stateDir, 'install-')); initializeFixer(recent, NOW);
  const first = await runSweep({ apply: true, stateDir: recent, webhook,
    deps: dependencies({ runs: [news(BASE)], enabled: ['news', 'weekly-blog'] }) });
  assert.equal(messages.length, 0);
  assert.equal(first.health.find((r) => r.job === 'seo-improvements').mode, 'disabled');
  assert.equal(first.health.find((r) => r.job === 'october-blog-backfill').mode, 'backfill');
  await runSweep({ apply: true, stateDir, webhook, deps: dependencies({ held: true }) });
  assert.equal(messages.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'last-useful-sweep.json'))).mode, 'hold');
  await runSweep({ apply: true, stateDir: recent, webhook, deps: dependencies({ busy: true }) });
  assert.equal(JSON.parse(fs.readFileSync(path.join(recent, 'last-useful-sweep.json'))).mode, 'busy');
});

test('missing/malformed input fails health without advancing the useful-sweep timestamp', async () => {
  const stateDir = fixture();
  const receipt = path.join(stateDir, 'last-useful-sweep.json');
  fs.writeFileSync(receipt, JSON.stringify({ version: 1, lastUsefulAt: BASE, status: 'success', mode: 'active' }));
  const deps = dependencies();
  deps.runs = () => readRuns(path.join(stateDir, 'missing'), NOW);
  const missing = await runSweep({ apply: true, stateDir, deps });
  assert.equal(missing.healthOk, false); assert.equal(missing.observation.readErrors, 1);
  const logs = path.join(stateDir, 'logs'); fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'broken.jsonl'), 'broken');
  deps.runs = () => readRuns(logs, NOW);
  assert.equal((await runSweep({ apply: true, stateDir, deps })).healthOk, false);
  deps.runs = () => [news(NOW, { endedAt: null })];
  assert.equal((await runSweep({ apply: true, stateDir, deps })).healthOk, false);
  deps.runs = () => [news('2026-12-04T00:00:00.000Z')];
  assert.equal((await runSweep({ apply: true, stateDir, deps })).healthOk, false);
  const after = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.equal(after.lastUsefulAt, BASE); assert.equal(after.status, 'failure');
  assert.equal(after.malformedCount, 1);
});

test('a truncated staging sibling does not veto a valid bounded production recovery', async () => {
  const stateDir = fixture(), logs = path.join(stateDir, 'logs'); fs.mkdirSync(logs);
  const receipt = path.join(stateDir, 'last-useful-sweep.json');
  fs.writeFileSync(receipt, JSON.stringify({ version: 1, lastUsefulAt: BASE, status: 'success' }));
  fs.writeFileSync(path.join(logs, 'weekly-blog-production-slot.jsonl'), [
    {event:'start',at:NOW,job:'weekly-blog',target:'production',slot:'slot'},
    {event:'failure',at:NOW,error:'cli-network'},
  ].map(JSON.stringify).join('\n'));
  fs.writeFileSync(path.join(logs, 'news-staging-sibling.jsonl'), JSON.stringify({event:'start',at:NOW,job:'news',target:'staging',slot:'sibling'}) + '\n{"event":');
  const runs = readRuns(logs, NOW);
  assert.equal(runs.length, 2); assert.equal(runs.diagnostics.badLines, 1);
  const starts = [], deps = dependencies({runs,enabled:['weekly-blog']});
  deps.start = (unit) => { starts.push(unit); return {status:0}; };
  const result = await runSweep({apply:true,stateDir,deps});
  assert.equal(result.act.result, 'started');
  assert.deepEqual(starts, ['lv-runner@weekly-blog:production:scheduled.service']);
  assert.equal(result.healthOk, false);
  const healthReceipt = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.equal(healthReceipt.lastUsefulAt, BASE); assert.equal(healthReceipt.status, 'failure');
  assert.equal(healthReceipt.malformedCount, 1); assert.equal(healthReceipt.badLines, 1);
});

test('17 healthy news no-post terminals reset liveness with zero same-day webhook messages', async (t) => {
  const stateDir = fixture(), { webhook, messages } = await receiver(t);
  for (let day = 0; day < 17; day++) {
    const now = new Date(Date.parse(BASE) + day * 24 * HOUR).toISOString();
    const result = await runSweep({ apply: true, stateDir, webhook, deps: dependencies({ now, runs: [news(now)] }) });
    assert.equal(result.notifications.ok, true);
    assert.equal(result.health.find((r) => r.job === 'news').lastTerminalAt, now);
  }
  assert.equal(messages.length, 0);
});

test('legacy generic failure stays unknown; explicit unsent delivery retries despite handled history, once', async (t) => {
  const stateDir = fixture(), { webhook, messages } = await receiver(t);
  const run = news(NOW, { outcome: 'failure', error: 'mystery-code' });
  const record = { at: NOW, run: run.file, decision: 'escalated', target: run.target, job: run.job, slot: run.slot };
  const args = { stateDir, now: NOW, installedAt: BASE, runs: [run], history: [record] };
  const unknown = await notifyFixer({ ...args, webhook });
  assert.equal(unknown.ok, false); assert.equal(messages.length, 0);
  const receipt = { target: run.target, job: run.job, slot: run.slot, stage: 'failure', status: 'unsent', at: NOW };
  const unsent = await notifyFixer({ ...args, webhook: '', receipts: [receipt] });
  assert.equal(unsent.ok, false);
  const retry = await notifyFixer({ ...args, webhook });
  assert.equal(retry.ok, true); assert.equal(messages.length, 1);
  await notifyFixer({ ...args, webhook }); assert.equal(messages.length, 1);
  const other = fixture();
  const settled = await notifyFixer({ ...args, stateDir: other, webhook, receipts: [{ ...receipt, status: 'sent' }] });
  assert.equal(settled.ok, true); assert.equal(messages.length, 1);
});

test('an unsent dead-man closes on recovery rather than sending a recovered backlog', async (t) => {
  const stateDir = fixture(), { webhook, messages } = await receiver(t);
  const fail = await runSweep({ apply: true, stateDir, webhook: '', deps: dependencies() });
  assert.equal(fail.notifications.ok, false);
  const recovery = await runSweep({ apply: true, stateDir, webhook, deps: dependencies({ runs: [news(NOW)] }) });
  assert.equal(recovery.notifications.ok, true); assert.equal(messages.length, 0);
});
