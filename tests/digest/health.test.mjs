import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { baseline, evaluateHealth } from '../../ops/weekly-digest/lib/health.mjs';
import { incidentKey, deliverIncident, readState, writeState } from '../../ops/weekly-digest/lib/incidents.mjs';
import { deliverDigest } from '../../ops/weekly-digest/lib/mac-delivery.mjs';
import { runHealth } from '../../ops/weekly-digest/run-health.mjs';
import { parseRun } from '../../ops/weekly-digest/lib/digest.mjs';

const START = '2026-12-01T12:00:00.000Z';
const HOUR = 3600_000;
const at = (hours) => new Date(Date.parse(START) + hours * HOUR).toISOString();
const dir = () => {
  const root = path.resolve('.pi/scratch/s2-alerts/tests');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'health-'));
};
const snapshot = (now = START) => ({ version: 1, observedAt: now, held: false, jobs: [{ job: 'news', period: 'daily', mode: 'enabled' }, { job: 'weekly-blog', period: 'weekly', mode: 'enabled' }], fixer: { lastUsefulAt: now }, stages: [], incidents: [] });
const run = (job, hours) => ({ target: 'production', job, slot: 'slot', outcome: 'success', startedAt: at(hours - 1), endedAt: at(hours) });
const evaluate = (hours, extra = {}) => evaluateHealth({ now: at(hours), state: baseline(START), snapshot: snapshot(at(hours)), runs: [run('news', 0), run('weekly-blog', 0)], ...extra });
const incident = { target: 'production', job: 'news', slot: '2026-12-01', stage: 'terminal', code: 'terminal-overdue' };
async function receiver(t) {
  const messages = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', d => { body += d; });
    req.on('end', () => { messages.push(JSON.parse(body)); res.end('ok'); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { messages, url: `http://127.0.0.1:${server.address().port}` };
}
test('daily crossing is strictly >26h, weekly strictly >8 days; stuck starts never reset', () => {
  assert.equal(evaluate(25 + 59/60).incidents.filter(r => r.job === 'news').length, 0);
  assert.equal(evaluate(26).incidents.filter(r => r.job === 'news').length, 0);
  assert.equal(evaluate(26 + 1/60).incidents.filter(r => r.job === 'news').length, 1);
  assert.equal(evaluate(191 + 59/60).incidents.filter(r => r.job === 'weekly-blog').length, 0);
  assert.equal(evaluate(192).incidents.filter(r => r.job === 'weekly-blog').length, 0);
  assert.equal(evaluate(192 + 1/60).incidents.filter(r => r.job === 'weekly-blog').length, 1);
  const runs = [run('news', 0), { ...run('news', 26), outcome: 'incomplete', endedAt: null }];
  assert.equal(evaluate(27, { runs }).incidents[0].job, 'news');
});
test('accepted install baseline prevents historical flood; disabled/backfill/hold labeled, re-enable restarts baseline', () => {
  assert.deepEqual(evaluate(0, { runs: [run('news', -500), run('weekly-blog', -500)] }).incidents, []);
  for (const mode of ['disabled', 'backfill']) {
    const snap = snapshot(at(240)); snap.jobs.forEach(j => { j.mode = mode; });
    const r = evaluate(240, { snapshot: snap });
    assert.equal(r.incidents.filter(i => ['news','weekly-blog'].includes(i.job)).length, 0);
    assert.ok(r.labels.some(l => l.mode === mode));
    const enabled = evaluate(241, { state: r.state });
    assert.equal(enabled.incidents.filter(i => ['news','weekly-blog'].includes(i.job)).length, 0);
  }
  const snap = snapshot(at(240)); snap.held = true;
  const held = evaluate(240, { snapshot: snap });
  assert.ok(held.labels.some(l => l.mode === 'hold'));
  assert.equal(held.incidents.filter(i => i.job === 'news').length, 0);
});
test('unreachable/malformed VM and missing fixer receipt are incidents, never green', () => {
  assert.equal(evaluate(1, { error: 'down' }).observerOk, false);
  assert.equal(evaluate(1, { snapshot: {} }).observerOk, false);
  const snap = snapshot(at(1)); snap.fixer = {};
  assert.ok(evaluate(1, { snapshot: snap }).incidents.some(i => i.job === 'ops-fixer' && i.code === 'receipt-missing'));
  const old = snapshot(at(27)); old.fixer.lastUsefulAt = START;
  assert.ok(evaluate(27, { snapshot: old }).incidents.some(i => i.code === 'fixer-overdue'));
});
test('persisted last terminal survives >3-day fetch gap; recovery closes and next outage has a new identity', () => {
  const first = evaluate(1);
  const within = evaluate(191, { state: first.state, runs: [] });
  assert.ok(!within.incidents.some(i => i.job === 'weekly-blog'));
  const missed = evaluate(193, { state: within.state, runs: [] });
  const old = missed.incidents.find(i => i.job === 'weekly-blog');
  const recovered = evaluate(194, { state: missed.state, runs: [run('news',194),run('weekly-blog',194)] });
  assert.ok(!recovered.incidents.some(i => i.job === 'weekly-blog'));
  const again = evaluate(387, { state: recovered.state, runs: [] }).incidents.find(i => i.job === 'weekly-blog');
  assert.notEqual(incidentKey(again), incidentKey(old));
});
test('17 daily news no-post terminals reset liveness and produce zero Slack messages', async (t) => {
  const r = await receiver(t), stateDir = dir();
  writeState(path.join(stateDir,'health.json'), baseline(START));
  for (let i = 0; i < 17; i++) {
    const now = at(i*24);
    const noPost = parseRun(`news-production-slot${i}.jsonl`, [
      {event:'start',at:now,target:'production',job:'news',slot:`slot${i}`},
      {event:'success',at:now,result:{reason:'no_eligible_candidate',noChanges:true}},
    ].map(JSON.stringify).join('\n'));
    const snap = snapshot(now); snap.jobs = [snap.jobs[0]];
    snap.stages = ['producer','delivery','ingest','agent','publisher'].map(stage=>({target:'production',job:`digest-${stage}`,stage,slot:'week',at:now,status:'success'}));
    const result = await runHealth({now,stateDir,snapshot:snap,runs:[noPost],route:{LV_MAC_SLACK_WEBHOOK_URL:r.url}});
    assert.equal(result.exitCode, 0);
  }
  assert.equal(r.messages.length,0);
});
test('Mac independent route delivers exactly once with removed VM route; replay and remote reconciliation stay quiet', async (t) => {
  const r = await receiver(t), stateDir = dir();
  writeState(path.join(stateDir,'health.json'), baseline(START));
  const snap = snapshot(at(27)); snap.jobs = [snap.jobs[0]];
  for (let i = 0; i < 2; i++) {
    const result = await runHealth({now:at(27),stateDir,snapshot:snap,runs:[],route:{LV_MAC_SLACK_WEBHOOK_URL:r.url}});
    assert.equal(result.exitCode,0);
  }
  assert.equal(r.messages.length,1);
  const file = path.join(dir(),'incidents.json');
  const result = await deliverIncident({incident,stateFile:file,webhook:r.url,receipts:[{...incident,status:'sent'}]});
  assert.equal(result.status,'already-sent'); assert.equal(r.messages.length,1);
});
test('missing route persists unsent and exits nonzero; explicit retry delivers after provisioning', async (t) => {
  const r = await receiver(t), stateDir = dir(); writeState(path.join(stateDir,'health.json'),baseline(START));
  const args = {now:at(1),stateDir,error:'down',route:{}};
  assert.equal((await runHealth(args)).exitCode,1);
  assert.ok(Object.values(readState(path.join(stateDir,'incidents.json')).incidents).some(i=>i.status==='unsent'));
  assert.equal((await runHealth({...args,route:{LV_MAC_SLACK_WEBHOOK_URL:r.url}})).exitCode,1); // observer remains down
  assert.equal(r.messages.length,1);
});
test('healthy observer with both routes missing persists a configuration incident and exits nonzero',async()=>{
  const stateDir=dir();writeState(path.join(stateDir,'health.json'),baseline(START));
  const result=await runHealth({now:START,stateDir,snapshot:snapshot(),runs:[],route:{}});
  assert.equal(result.exitCode,1);
  assert.equal(result.deliveries[0].job,'mac-observer');assert.equal(result.deliveries[0].status,'unsent');
});
test('Mac recovery closes the durable incident without a recovered backlog send',async(t)=>{
  const r=await receiver(t),stateDir=dir();writeState(path.join(stateDir,'health.json'),baseline(START));
  const route={LV_MAC_SLACK_WEBHOOK_URL:r.url},snap=snapshot(at(27));snap.jobs=[snap.jobs[0]];
  await runHealth({now:at(27),stateDir,snapshot:snap,runs:[],route});
  snap.observedAt=at(28);snap.fixer.lastUsefulAt=at(28);
  await runHealth({now:at(28),stateDir,snapshot:snap,runs:[run('news',28)],route});
  assert.ok(Object.values(readState(path.join(stateDir,'incidents.json')).incidents).some(r=>r.status==='sent'&&r.closedAt));
  assert.equal(r.messages.length,1);
});
test('unknown sends and crash sending receipts do not retry or fall back blindly', async () => {
  const stateFile=path.join(dir(),'incidents.json'); let sends=0, fallback=0;
  const args={incident,stateFile,webhook:'http://127.0.0.1:1',send:async()=>{sends++;throw Error('timeout');},hermes:async()=>{fallback++;return {messageId:'m'};}};
  assert.equal((await deliverIncident(args)).status,'unknown');
  assert.equal((await deliverIncident(args)).status,'unknown');
  assert.equal(sends,1); assert.equal(fallback,0);
  assert.equal((await deliverIncident({...args,stateFile:path.join(dir(),'remote.json'),receipts:[{...incident,status:'unknown'}]})).status,'unknown');
  assert.equal(sends,1);
});
test('digest-stage failure is immediate; VM notifier receipt suppresses duplicate Mac send',async(t)=>{
  const r=await receiver(t),stateDir=dir();writeState(path.join(stateDir,'health.json'),baseline(START));
  const snap=snapshot(at(1));snap.stages=[{version:1,target:'production',job:'digest-agent',stage:'agent',slot:'2026-W49',at:at(1),status:'failure',code:'agent-failed'}];
  snap.incidents=[{target:'production',job:'digest-agent',stage:'agent',slot:'2026-W49',at:at(1),status:'sent'}];
  const result=await runHealth({now:at(1),stateDir,snapshot:snap,runs:[],route:{LV_MAC_SLACK_WEBHOOK_URL:r.url}});
  assert.equal(result.deliveries[0].status,'already-sent');assert.equal(r.messages.length,0);
});
test('different install baselines and an ambiguous VM dead-man reuse one incident identity',async(t)=>{
  const r=await receiver(t),stateDir=dir();writeState(path.join(stateDir,'health.json'),baseline(START));
  const snap=snapshot(at(27));snap.jobs=[snap.jobs[0]];
  snap.incidents=[{target:'production',job:'news',stage:'terminal',slot:'since:2026-12-01T11:59:00.000Z',at:at(26.5),status:'unknown'}];
  const result=await runHealth({now:at(27),stateDir,snapshot:snap,runs:[],route:{LV_MAC_SLACK_WEBHOOK_URL:r.url}});
  assert.equal(result.exitCode,1);assert.equal(result.deliveries[0].status,'unknown');assert.equal(r.messages.length,0);
});
test('digest primary route posts full text once; missing primary uses async Hermes fallback', async(t)=>{
  const r=await receiver(t), text='ISO week 49: blog 2/2, news 0';
  const args={text,incident:{...incident,job:'digest-delivery',stage:'delivery'},stateFile:path.join(dir(),'digest.json'),route:{LV_MAC_SLACK_WEBHOOK_URL:r.url}};
  assert.equal((await deliverDigest(args)).status,'sent');
  assert.equal((await deliverDigest(args)).status,'already-sent');
  assert.deepEqual(r.messages,[{text}]);
  let fallback=0;
  assert.equal((await deliverDigest({...args,stateFile:path.join(dir(),'digest.json'),route:{LV_MAC_HERMES_FALLBACK:'1'},hermes:async(body)=>{assert.equal(body,text);fallback++;return {messageId:'m'};}})).status,'sent');
  assert.equal(fallback,1);
});
test('running health command baseline + VM-down fixture delivers one incident across subprocess replay',async(t)=>{
  const r=await receiver(t), root=dir(), stateDir=path.join(root,'state');
  const route=path.join(root,'route.env'), fixture=path.join(root,'down.json');
  fs.writeFileSync(route,`LV_MAC_SLACK_WEBHOOK_URL=${r.url}\n`,{mode:0o600});
  fs.writeFileSync(fixture,'{"snapshot":null}');
  const command=(extra)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['ops/weekly-digest/run-health.mjs','--state-dir',stateDir,'--route-env',route,'--date',START,...extra],{stdio:['ignore','pipe','pipe']});
    let out='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>out+=d);child.on('error',reject);child.on('close',code=>resolve({code,out}));
  });
  assert.equal((await command(['--baseline'])).code,0);
  const first=await command(['--snapshot',fixture]);assert.equal(first.code,1);assert.match(first.out,/"status":"sent"/);
  const second=await command(['--snapshot',fixture]);assert.equal(second.code,1);assert.match(second.out,/already-sent/);
  assert.equal(r.messages.length,1);
});
