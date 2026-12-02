import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { seededDb, publishDirect, hasTestDb } from '../content/fixtures/content-db.mjs';
import { runWeeklyBlog, classifyCliFailure } from '../../ops/exedev-runner/runner.mjs';
import { buildSourcePack, canonicalJson } from '../../scripts/automation/blog-source-pack.mjs';
import { topicKey } from '../../scripts/automation/topic-queue.mjs';
import { weekStartUtc, reserveSlot, recordAttempt, attachSubmission, releaseSlot } from '../../scripts/content/cadence.mjs';
import { readLive, createSubmission } from '../../scripts/content/store.mjs';
import { modules, groundedPost } from './fake-cadence.mjs';
const ROOT = process.cwd();
const skip = !hasTestDb && 'CONTENT_TEST_DATABASE_URL not set';
const WEEK = weekStartUtc(new Date());
const at = (day, week = WEEK) => new Date(Date.parse(`${week}T12:00:00Z`) + day * 86400000);

async function stack(t) {
  const handle = await seededDb();
  const worker = new Worker(new URL('./site-worker.mjs', import.meta.url), { workerData: { url: handle.url, name: handle.name } });
  const [ready] = await once(worker, 'message');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-held-runner-'));
  fs.mkdirSync(path.join(repo, 'public/images/blog'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(repo, 'scripts'));
  fs.symlinkSync(path.join(ROOT, 'public/images/og'), path.join(repo, 'public/images/og'));
  const pass = path.join(repo, 'pass.json');
  fs.writeFileSync(pass, JSON.stringify({ reviews: [{ overall: 8.5, findings: [] }] }));
  const x = { db: handle.db, repo, origin: ready.origin, now: at(0), calls: [], generated: [], log: [] };
  t.after(async () => { const exited = once(worker, 'exit'); worker.postMessage({ type: 'close' }); await exited; await handle.close(); });
  const read = (file) => JSON.parse(fs.readFileSync(path.join(repo, 'data', `${file}.json`), 'utf8'));
  const cli = (args, allowExit = []) => {
    x.calls.push(args);
    const script = ['gate','prepare'].includes(args[0]) ? ['--script', pass] : [];
    const fault = ['prepare','release'].includes(args[0]) ? x.fault : null;
    if (fault) x.fault = null;
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', CONTENT_DATABASE_URL: handle.url, CONTENT_DATABASE_URL_UNPOOLED: handle.url,
      CONTENT_DB_NAME: handle.name, CONTENT_SITE_URL: ready.origin, CONTENT_DEPLOY_HOOK_URL: `${ready.origin}/hook`, SLACK_WEBHOOK_URL: `${ready.origin}/slack`, LV_TEST_NOW: x.now.toISOString() };
    if (fault) env.LV_TEST_FAULT = fault;
    const result = spawnSync(process.execPath, [path.join(ROOT, 'tests/runner/held-cli-driver.mjs'), ...args, ...script], { cwd: repo, env, encoding: 'utf8' });
    const cliFailure = result.status ? classifyCliFailure(process.execPath, ['scripts/content/cli.mjs', ...args], result) : null;
    if (result.status && !allowExit.includes(result.status)) throw Object.assign(new Error(`CLI ${args[0]} exit ${result.status}`), { cliFailure });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, ...(cliFailure ? { cliFailure } : {}) };
  };
  x.cli = (args) => JSON.parse(cli([...args, '--target', 'test']).stdout);
  x.siteState = async () => { worker.postMessage({ type: 'state' }); return (await once(worker, 'message'))[0]; };
  x.deps = { repo, stateRoot: repo, modules, now: () => x.now, cli, alertsEnabled: false, log: (event, detail) => x.log.push({ event, ...detail }),
    exportSnapshot: () => { x.cli(['export', '--root', repo]); return { businesses: read('businesses'), posts: read('posts'), services: read('services'), topics: read('topics'), queue: read('topic-queue'), snapshotId: 'fixture' }; },
    generate: (title, schedule) => {
      const pack = buildSourcePack({ topic: title, businesses: read('businesses'), posts: read('posts'), services: read('services'), topics: read('topics'), now: x.now }).pack;
      assert.ok(pack);
      const post = groundedPost(pack, title, new Date(schedule?.releaseAt ?? x.now).toISOString().slice(0, 10));
      const sidecar = `tasks/auto-blog-runs/${x.now.toISOString().slice(0, 10)}-${pack.intentKey}-source-pack.json`;
      fs.mkdirSync(path.dirname(path.join(repo, sidecar)), { recursive: true });
      fs.writeFileSync(path.join(repo, sidecar), canonicalJson(pack));
      fs.copyFileSync(path.join(ROOT, 'public/images/blog/best-restaurants-liberty-village-2026-definitive-guide.jpg'), path.join(repo, 'public', post.image));
      fs.writeFileSync(path.join(repo, 'data/posts.json'), JSON.stringify([...read('posts'), post]));
      x.generated.push({ title, schedule });
      return ['data/posts.json', `public${post.image}`, sidecar];
    },
  };
  const titles = ['Dinner Spots', 'Food and Drink'];
  await publishDirect(handle.db, { idempotencyKey: 'held-queue', items: titles.map(title => { const payload = { key: topicKey('blog', title, 'blog/auto-'), kind: 'blog', title, source: 'gsc', rationale: 'fixture', addedAt: x.now.toISOString(), attempts: 0, branchPrefix: 'blog/auto-' }; return { dataset: 'topic-queue', key: payload.key, payload }; }) });
  x.run = (prepareOnly = false) => runWeeklyBlog({ target: 'test', slot: '202612021100-held', request: { prepareOnly }, deps: x.deps });
  return x;
}

test('real runner: Mon/Tue prepare remains private, Wed/Sun release original revisions and next week has no held backlog', { skip }, async (t) => {
  const x = await stack(t);
  const before = await readLive(x.db);
  const prepared = x.run(true);
  assert.equal(prepared.prepareOnly, true);
  assert.equal(prepared.preparedCount, 2);
  assert.equal((await readLive(x.db)).snapshot_id, before.snapshot_id, 'prepare never publishes any dataset');
  const ids = (await x.db.query("select id from content.submissions where state='prepared' order by id")).rows.map(r => Number(r.id));
  assert.equal(ids.length, 2);
  assert.ok(x.generated.every(g => g.schedule?.releaseAt));
  x.now = at(1);
  x.run(true);
  assert.equal(x.generated.length, 2, 'Tue resumes held work without regeneration');
  x.now = at(2);
  const wed = x.run();
  assert.equal(wed.contentCount, 1);
  assert.equal(wed.reason, 'held-for-scheduled-release');
  x.now = at(6);
  assert.equal(x.run().contentCount, 2);
  assert.equal(x.generated.length, 2);
  const publications = (await x.db.query('select submission_id,published_rev from content.submission_items where submission_id=any($1::bigint[])', [ids])).rows;
  assert.deepEqual(publications.map(p => p.published_rev), [1,1]);
  assert.equal(x.run().contentCount, 2, 'same exact public revisions counted once');
  assert.equal(x.cli(['cadence','unresolved','--lane','content']).length, 0);
  assert.equal(x.calls.some(c => c[0] === 'gate' && ids.includes(Number(c[c.indexOf('--submission') + 1]))), false);
  x.now = at(7);
  assert.throws(() => x.run(true), /cadence content deficit/);
  assert.equal(x.cli(['cadence','unresolved','--lane','content']).length, 0, 'consumed prior week never becomes a held backlog');
});

for (const refusal of ['unsupported-grounding', 'insufficient-sources']) {
  test(`prepare-only ${refusal} closes its attempt without evidence discovery or public effects`, { skip }, async (t) => {
    const x = await stack(t);
    const live = await readLive(x.db);
    await publishDirect(x.db, { idempotencyKey: 'single-category-sources', items: live.datasets.businesses.records.map(b => ({
      dataset: 'businesses', key: b.slug, expectedLiveRev: live.datasets.businesses.entries[b.slug].rev, payload: { ...b, category: 'restaurants' },
    })) });
    const before = await readLive(x.db);
    const beforeSite = await x.siteState();
    const generate = x.deps.generate;
    const schedules = [], discoveries = [], refills = [];
    x.deps.generate = (title, schedule) => {
      schedules.push(schedule);
      if (schedules.length === 1) throw Object.assign(new Error('blog generated no post'), { groundedRefusal: refusal });
      return generate(title, schedule);
    };
    x.deps.discoverEvidence = (...args) => { discoveries.push(args); return { state: 'pending' }; };
    x.deps.replenish = (...args) => { refills.push(args); };
    let error;
    try { x.run(true); } catch (caught) { error = caught; }
    assert.equal(discoveries.length, 0, 'prepare-only must never call the public evidence path');
    assert.equal(refills.length, 0, 'prepare-only must never source a refill');
    if (error) assert.match(error.message, /cadence content deficit/);
    assert.equal((await readLive(x.db)).snapshot_id, before.snapshot_id);
    assert.deepEqual(await x.siteState(), beforeSite, 'no deploy hook or notification effects');
    assert.equal(x.calls.some(c => c[0] === 'cadence' && c[1].startsWith('evidence-')), false);
    assert.equal(x.calls.some(c => ['submit', 'gate', 'release', 'deploy'].includes(c[0])), false);
    assert.equal((await x.db.query('select count(*)::int as n from content.cadence_evidence_retries')).rows[0].n, 0);
    const attempts = x.cli(['cadence', 'status', '--week-start', WEEK]).attempts;
    assert.equal(attempts[0].outcome, 'failed-before-submit');
    assert.equal(attempts[0].submission_id, null);
    for (const schedule of schedules) {
      assert.ok([1, 2].includes(schedule.slotNumber));
      assert.equal(schedule.releaseAt, new Date(Date.parse(`${WEEK}T11:00:00Z`) + (schedule.slotNumber === 1 ? 2 : 6) * 86400000).toISOString());
    }
  });
}

test('prepare admission StateError closes unsubmitted attempts when pending public work fills capacity', { skip }, async (t) => {
  const x = await stack(t);
  const sample = (await readLive(x.db)).datasets.posts.records.find(p => p.category !== 'news');
  for (const slug of ['pending-output-one', 'pending-output-two']) {
    await publishDirect(x.db, { kind: 'blog', idempotencyKey: slug, items: [{ dataset: 'posts', key: slug, payload: { ...sample, slug, title: slug } }] });
  }
  const before = (await readLive(x.db)).snapshot_id;
  const beforeSite = await x.siteState();
  let error;
  try { x.run(true); } catch (caught) { error = caught; }
  assert.ok(x.generated.length > 0, 'the admission refusal must follow a generated candidate');
  assert.equal(x.cli(['cadence', 'unresolved', '--lane', 'content']).length, 0, 'an admission StateError must not leave an open attempt');
  assert.match(error?.message ?? '', /cadence content deficit/);
  const attempts = x.cli(['cadence', 'status', '--week-start', WEEK]).attempts;
  assert.ok(attempts.every(a => a.outcome === 'failed-before-submit' && a.submission_id === null));
  assert.equal((await readLive(x.db)).snapshot_id, before);
  assert.deepEqual(await x.siteState(), beforeSite);
  assert.equal((await x.db.query("select count(*)::int as n from content.submissions where state in ('preparing','prepared')")).rows[0].n, 0);
});

for (const phase of ['held:inserted','recordRound:go','held:prepared','publishSubmission']) {
  test(`real runner resumes ${phase} fault using the original held attempt`, { skip }, async (t) => {
    const x = await stack(t);
    if (phase === 'publishSubmission') { x.run(true); x.now = at(2); }
    x.fault = phase;
    assert.throws(() => x.run(phase !== 'publishSubmission'));
    const attempts = x.cli(['cadence','status','--week-start',WEEK]).attempts;
    assert.ok(attempts[0].submission_id, 'insert and attempt attachment survive the fault');
    const id = Number(attempts[0].submission_id);
    const generated = x.generated.length;
    const result = x.run(phase !== 'publishSubmission');
    assert.equal(result[phase === 'publishSubmission' ? 'contentCount' : 'preparedCount'], phase === 'publishSubmission' ? 1 : 2);
    assert.equal(Number(x.cli(['cadence','status','--week-start',WEEK]).attempts[0].submission_id), id);
    assert.equal(x.generated.length, phase === 'publishSubmission' ? generated : 2, 'resume never regenerates the original held submission');
    assert.equal((await x.db.query('select count(*)::int as n from content.revisions where submission_id=$1', [id])).rows[0].n, 1);
  });
}

test('real runner expires missed Wednesday/old Sunday holds before next-week preparation; never-public intents get new reviews', { skip }, async (t) => {
  const x = await stack(t);
  x.run(true);
  const ids = (await x.db.query("select id from content.submissions where state='prepared' order by id")).rows.map(r=>Number(r.id));
  x.now = at(7);
  const result = x.run(true);
  assert.equal(result.preparedCount, 2);
  const prior = (await x.db.query('select state,decision from content.submissions where id=any($1::bigint[])', [ids])).rows;
  assert.ok(prior.every(s=>s.state==='rejected' && s.decision==='held-expired'));
  assert.equal(x.generated.length, 4);
  assert.equal(x.cli(['cadence','unresolved','--lane','content','--limit','21']).every(a=>a.week_start_utc===weekStartUtc(x.now)), true);
});

test('real runner cancels unused holds when unrelated valid publications fill the weekly target', { skip }, async (t) => {
  const x = await stack(t);
  x.run(true);
  const sample = (await readLive(x.db)).datasets.posts.records.find(p=>p.category!=='news');
  for (const slug of ['outside-output-one','outside-output-two']) {
    const p = await publishDirect(x.db, { kind:'blog', idempotencyKey:slug, items:[{dataset:'posts',key:slug,payload:{...sample,slug,title:slug}}] });
    await x.db.query("update content.submissions set smoke_passed_at=now() where id=$1",[p.submissionId]);
    await x.db.query("update content.submission_items set smoke='passed' where submission_id=$1",[p.submissionId]);
  }
  // The local alias rebuild is driven through the existing deploy hook.
  await fetch(`${x.origin}/hook`, {method:'POST'});
  x.now = at(2);
  assert.equal(x.run().contentCount, 2);
  assert.equal((await x.db.query("select count(*)::int as n from content.submissions where state in ('preparing','prepared')")).rows[0].n, 0);
  assert.equal(x.generated.length,2);
});

for (const priorWeek of [false, true]) {
  test(`prepare-only never gates or deploys an ordinary ${priorWeek ? 'prior-week' : 'current-week'} submission`, { skip }, async (t) => {
    const x = await stack(t);
    const slotRef = { target: 'test', weekStart: weekStartUtc(at(priorWeek ? -7 : 0)), lane: 'content', slotNumber: 1 };
    const { token } = await reserveSlot(x.db, { ...slotRef, owner: 'ordinary-writer' });
    const recorded = await recordAttempt(x.db, { slotRef, token, intentFingerprint: 'ordinary-pending', topicKey: 'ordinary-pending', sourcePackDigest: 'fixture' });
    const sample = (await readLive(x.db)).datasets.posts.records[0];
    const { submissionId } = await createSubmission(x.db, { kind: 'blog', target: 'test', actor: 'ordinary-writer', idempotencyKey: recorded.idempotencyKey,
      items: [{ dataset: 'posts', key: 'ordinary-pending', payload: { ...sample, slug: 'ordinary-pending' } }] });
    await attachSubmission(x.db, { idempotencyKey: recorded.idempotencyKey, token, submissionId });
    await releaseSlot(x.db, slotRef, token);
    const before = (await readLive(x.db)).snapshot_id;
    assert.throws(() => x.run(true), priorWeek ? /prior content publication pending/ : /publish or propagation pending/);
    assert.equal((await readLive(x.db)).snapshot_id, before);
    assert.equal(x.cli(['show', '--submission', String(submissionId)]).submission.state, 'open');
    assert.equal(x.calls.some(c => ['gate','release','deploy'].includes(c[0])), false);
    if (priorWeek) assert.equal(x.generated.length, 0, 'prior unresolved publication fences fresh preparation');
  });
}

test('real runner closes a deterministic held release refusal before admitting a fresh review', { skip }, async (t) => {
  const x = await stack(t);
  x.run(true);
  const original = (await x.db.query("select id from content.submissions where state='prepared' order by id")).rows.map(r => Number(r.id));
  // Approved image bytes drift after prepare. The real release policy refuses them.
  const hero = (await x.db.query('select path from content.assets limit 1')).rows[0];
  assert.ok(hero);
  await x.db.query('update content.assets set bytes=$2 where path=$1', [hero.path, Buffer.from('changed-after-approval')]);
  x.now = at(2);
  try { x.run(); } catch (error) { assert.match(error.message, /cadence content deficit|publication pending/); }
  assert.equal(x.cli(['show', '--submission', String(original[0])]).submission.decision, 'held-expired');
  assert.equal(x.cli(['show', '--submission', String(original[0])]).submission.live_seq, null);
  assert.equal(x.calls.some(c => c[0] === 'outcome' && c.includes('error')), false, 'held closure is not settled twice');
});
