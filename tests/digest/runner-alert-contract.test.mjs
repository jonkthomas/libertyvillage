import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { runnerAlertDetails, runnerAlertPlan } from '../../ops/weekly-digest/lib/runner-alert-contract.mjs';
import { deliverIncident, incidentKey } from '../../ops/weekly-digest/lib/incidents.mjs';
import { parseRun } from '../../ops/weekly-digest/lib/digest.mjs';

const args = { target: 'production', job: 'weekly-blog', slot: '20261202T1100-scheduled' };
const fixture = (i) => [
  { at: '2026-12-02T12:17:00Z', event: 'start', job: 'news', target: 'production', slot: `news-${i}` },
  { at: '2026-12-02T12:18:00Z', event: 'news-decision', status: 'no_eligible_candidate', published: 0 },
  { at: '2026-12-02T12:18:01Z', event: 'success', result: { noChanges: true } },
].map(JSON.stringify).join('\n');

test('phase-B contract: 17 real-shaped news no-post logs remain digest-only; technical and roundup hold notify', () => {
  let notifications = 0;
  const runs = Array.from({ length: 17 }, (_, i) => parseRun(`news-production-news-${i}.jsonl`, fixture(i)));
  for (const run of runs) {
    if (runnerAlertPlan({ target: run.target, job: run.job, slot: run.slot, terminal: run.outcome,
      newsStatus: run.newsDecision.status, errorCode: run.newsDecision.errorCode })) notifications++;
  }
  assert.equal(notifications, 0);
  assert.equal(runs.filter((r) => r.newsDecision.status === 'no_eligible_candidate').length, 17);
  assert.ok(runnerAlertPlan({ ...args, job: 'news', terminal: 'failure', reason: 'no healthy news source' }));
  assert.ok(runnerAlertPlan({ ...args, job: 'news', newsStatus: 'no_eligible_candidate', errorCode: 'model_timeout' }));
  const held = runnerAlertPlan({ ...args, job: 'weekly-roundup', roundupHeld: true, edition: '2026-W49' });
  assert.equal(held.slot, '2026-W49');
  assert.equal(runnerAlertPlan({ ...args, cadenceMet: true, observedBlogs: 2 }), null);
});

test('phase-B contract: pre-DB, gate rejection, no-throw deficit and partial result share one incident and safe text', async (t) => {
  const root = path.resolve('.pi/scratch/s2-alerts'); fs.mkdirSync(root, { recursive: true });
  const stateDir = fs.mkdtempSync(path.join(root, 'contract-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const received = [];
  const receiver = http.createServer((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => { received.push(JSON.parse(body)); response.writeHead(200); response.end('ok'); });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const webhook = `http://127.0.0.1:${receiver.address().port}/incident`;
  const cases = [
    { terminal: 'failure', reason: 'preflight-failed' },
    { terminal: 'failure', reason: 'gate blocked or rejected' },
    { cadenceMet: false, observedBlogs: 0 }, { cadenceMet: false, observedBlogs: 1 },
  ];
  const plans = cases.map((options) => runnerAlertPlan({ ...args, ...options }));
  assert.equal(new Set(plans.map(incidentKey)).size, 1);
  for (const plan of plans) {
    await deliverIncident({ incident: plan, stateFile: path.join(stateDir, 'runner.json'), webhook, now: '2026-12-02T13:00:00Z' });
  }
  assert.equal(received.length, 1);
  const replay = await deliverIncident({ incident: plans[0], stateFile: path.join(stateDir, 'fixer.json'), webhook,
    receipts: [{ ...plans[0], status: 'sent' }], now: '2026-12-02T14:00:00Z' });
  assert.equal(replay.status, 'already-sent');
  assert.equal(received.length, 1);
  assert.match(runnerAlertDetails(plans.at(-1)), /Blog output 1\/2; remaining 1/);
  assert.match(runnerAlertDetails(plans[0]), /preflight-failed/);
  const privateReason = runnerAlertPlan({ ...args, terminal: 'failure', reason: 'private customer stderr' });
  assert.doesNotMatch(runnerAlertDetails(privateReason), /private customer stderr/);
});
