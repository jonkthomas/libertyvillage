// Executed state transitions on disposable LOCAL PostgreSQL, through the real
// CLI dispatcher, gate, publication transaction and HTTP smoke/compensation.
import './fixtures/agent-sdk-mock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildSourcePack, canonicalJson, verifySourcePack } from '../../scripts/automation/blog-source-pack.mjs';
import { GATE_MODEL } from '../../scripts/automation/constants.mjs';
import { candidateDigest } from '../../scripts/content/canonical.mjs';
import { checkTopicGroundability } from '../../scripts/automation/topic-queue.mjs';
import * as store from '../../scripts/content/store.mjs';
import * as cadence from '../../scripts/content/cadence.mjs';
import { gateContent, heldPolicyIdentity } from '../../scripts/content/gate.mjs';
import { runCli } from '../../scripts/content/cli.mjs';
import { seededDb, localSite, baselineFile, FAST_SMOKE, publishDirect } from './fixtures/content-db.mjs';

const ROOT = process.cwd();
const scratch = path.join(ROOT, '.pi/scratch/held');
execFileSync('git', ['check-ignore', scratch]);
fs.mkdirSync(scratch, { recursive: true });
const WEEK = cadence.weekStartUtc(new Date());
const at = (day, week = WEEK) => new Date(Date.parse(`${week}T12:00:00.000Z`) + day * 86400000);

async function fixture(t) {
  const h = await seededDb();
  const site = await localSite(h.db);
  await site.build();
  const root = fs.mkdtempSync(path.join(scratch, 'case-'));
  t.after(async () => {
    try {
      const submissions = (await h.db.query(`select id,state,decision,round,release_at,prepared_at,live_seq,
        prepared_identity->>'candidateDigest' as candidate_digest,held_closure,held_release_receipt from content.submissions where held_binding is not null order by id`)).rows;
      const attempts = (await h.db.query(`select target,week_start_utc::text,lane,slot_number,ordinal,submission_id,outcome,source_pack_digest
        from content.cadence_attempts order by week_start_utc,slot_number,ordinal`)).rows;
      const revisions = (await h.db.query(`select i.submission_id,i.dataset,i.key,i.published_rev,i.smoke,e.live_rev
        from content.submission_items i join content.submissions s on s.id=i.submission_id join content.entries e using(dataset,key)
        where s.held_binding is not null order by i.submission_id`)).rows;
      fs.writeFileSync(path.join(root, 'transitions.json'), JSON.stringify({ name: t.name, target: 'test', week: WEEK,
        head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), submissions, attempts, revisions }, null, 2));
    } finally { await site.close(); await h.close(); }
  });
  const saved = { ...process.env };
  Object.assign(process.env, site.env, { CONTENT_DATABASE_URL: h.url, CONTENT_DATABASE_URL_UNPOOLED: h.url, CONTENT_DB_NAME: h.name });
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); });
  let now = at(0), fault, verdict = { overall: 8.5, findings: [] };
  const ctx = { ...h, site, root, now: (date) => { now = date; }, crash: (phase) => { fault = phase; }, verdict: (value) => { verdict = value; } };
  const deps = { smoke: FAST_SMOKE, clock: () => now.getTime(),
    review: async ({ contentSha }) => ({ ...verdict, model: GATE_MODEL, commit_sha: contentSha }),
    onPhase: (phase) => { if (fault === phase) { fault = null; throw new Error(`fault:${phase}`); } } };
  const runtime = { env: site.env, deps, checkout: ROOT };
  ctx.cli = (args) => runCli([...args, ...(!args.includes('--target') ? ['--target', 'test'] : []), '--actor', 'uat:held'], {
    delegates: { heldRuntime: runtime, gateContent: (db, opts) => gateContent(db, opts, runtime) },
  });
  ctx.make = async ({ slot = 1, topic = 'Dinner Spots', release = at(2), slug = `held-dinner-${slot}`, week = WEEK } = {}) => {
    const live = await store.readLive(h.db);
    const records = (name) => live.datasets[name].records;
    const built = buildSourcePack({ topic, businesses: records('businesses'), posts: records('posts'), services: records('services'), topics: records('topics'), now });
    assert.equal(built.ok, true, built.reason);
    const pack = built.pack;
    const ref = { target: 'test', weekStart: week, lane: 'content', slotNumber: slot };
    const claim = await cadence.reserveSlot(h.db, { ...ref, owner: 'uat:held' });
    assert.equal(claim.reserved, true);
    const ground = checkTopicGroundability({ title: topic, kind: 'blog', businesses: records('businesses'), livePosts: records('posts'), services: records('services'), guides: records('topics') });
    const attempt = await cadence.recordAttempt(h.db, { slotRef: ref, token: claim.token, intentFingerprint: ground.fingerprint, topicKey: pack.intentKey, sourcePackDigest: pack.fingerprint });
    const dir = path.join(root, slug);
    fs.mkdirSync(path.join(dir, 'public/images/blog'), { recursive: true });
    const day = release.toISOString().slice(0, 10);
    const post = { slug, title: `${topic} notes`, description: 'A short neighbourhood guide.',
      content: `## Where to go\n\n${pack.sources.map((s) => `[${s.name}](/directory/${s.id}) is listed in the Liberty Village directory.`).join('\n\n')}\n`,
      publishedAt: day, updatedAt: day, category: 'lifestyle', tags: ['food', 'liberty village', 'guide', 'local'],
      answerBlock: 'Liberty Village has several places worth a visit.',
      faqs: [1, 2, 3, 4].map((n) => ({ question: `Question ${n}?`, answer: `Answer ${n}.` })),
      image: `/images/blog/${slug}.jpg`, relatedServices: [], relatedTopics: [], relatedPosts: [],
      keyTakeaways: ['One', 'Two', 'Three', 'Four'], author: 'LibertyVillage.co' };
    // Actual valid JPEG, also used by the running Next reader journey.
    fs.copyFileSync(path.join(ROOT, 'public/images/blog/best-restaurants-liberty-village-2026-definitive-guide.jpg'), path.join(dir, 'public', post.image.slice(1)));
    fs.writeFileSync(path.join(dir, 'post.json'), JSON.stringify(post));
    fs.writeFileSync(path.join(dir, 'pack.json'), canonicalJson(pack));
    const args = ['prepare', '--root', dir, '--record-file', path.join(dir, 'post.json'), '--dataset', 'posts', '--baseline', await baselineFile(h.db),
      '--source-pack', path.join(dir, 'pack.json'), '--idempotency-key', attempt.idempotencyKey, '--week-start', week,
      '--slot-number', String(slot), '--token', claim.token, '--release-at', release.toISOString()];
    return { pack, ref, token: claim.token, key: attempt.idempotencyKey, args, slug, post, dir };
  };
  ctx.prepare = async (work) => {
    const result = await ctx.cli(work.args);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.result.state, 'prepared');
    work.id = result.result.submissionId;
    return work;
  };
  ctx.release = (work) => ctx.cli(['release', '--submission', String(work.id), '--token', work.token]);
  return ctx;
}

test('Monday prepare invisible; early/generic refusal; Wednesday release, exact revision counted once', async (t) => {
  const x = await fixture(t);
  const before = await store.readLive(x.db);
  const work = await x.prepare(await x.make());
  const held = await store.getSubmission(x.db, work.id);
  assert.equal(held.submission.state, 'prepared');
  assert.equal(held.submission.prepared_identity.policyIdentity, heldPolicyIdentity());
  await assert.rejects(x.db.query('update content.submissions set release_at=release_at-interval \'1 day\' where id=$1', [work.id]), /held-immutable/);
  await assert.rejects(x.db.query("update content.submissions set state='gating' where id=$1", [work.id]), /held-immutable/);
  await assert.rejects(x.db.query("update content.submissions set prepared_identity='{}'::jsonb where id=$1", [work.id]), /held-immutable/);
  assert.deepEqual((await store.readLive(x.db)).snapshot_id, before.snapshot_id);
  assert.equal(x.site.state.hookPosts, 0);
  assert.equal((await fetch(`${x.site.origin}/blog/${work.slug}`)).status, 404);
  const reader = process.env.LV_HELD_BROWSER === '1' ? await (await import('./fixtures/held-browser.mjs')).heldReader(x.db, work, scratch) : null;
  if (reader) t.after(() => reader.close());
  await assert.rejects(x.cli(['gate', '--submission', String(work.id)]), /held submission requires/);
  await assert.rejects(x.release(work), /not due/);
  await assert.rejects(x.cli(['release', '--submission', String(work.id), '--token', work.token, '--target', 'staging']), /target mismatch/);
  const claim = await store.claimSubmission(x.db, work.id, { owner: 'generic' });
  await assert.rejects(store.publishSubmission(x.db, work.id, claim.token), /invalid state: prepared/);
  await store.releaseClaim(x.db, work.id, claim.token);
  // Multi-day resumption uses the attempt, with a NEW short lease.
  await cadence.releaseSlot(x.db, work.ref, work.token);
  work.token = (await cadence.reserveSlot(x.db, { ...work.ref, owner: 'release' })).token;
  x.now(at(2));
  const released = await x.release(work);
  assert.equal(released.exitCode, 0, JSON.stringify(released));
  assert.equal(released.result.state, 'published');
  await reader?.released();
  assert.ok((await fetch(`${x.site.origin}/blog/${work.slug}`)).ok);
  assert.ok((await fetch(`${x.site.origin}/directory/${work.pack.sources[0].id}`)).ok);
  assert.ok((await fetch(`${x.site.origin}/blog/${work.slug}`)).ok, 'reload');
  const original = (await store.getSubmission(x.db, work.id)).submission.context.sourcePack.pack;
  assert.deepEqual(original, work.pack, 'recapture never rewrites original pack');
  const receipt = (await store.getSubmission(x.db, work.id)).submission.held_release_receipt;
  assert.equal(receipt.sourceFingerprint, work.pack.fingerprint);
  assert.equal(receipt.capturedAt, at(2).toISOString());
  assert.notEqual(receipt.sourceSha256, held.submission.context.sourcePack.sha256);
  assert.equal((await x.release(work)).result.liveSeq, released.result.liveSeq);
  const observe = await cadence.createAliasObserver({ siteUrl: x.site.origin });
  const counts = await cadence.countCurrentWeek(x.db, { target: 'test', weekStart: WEEK, observe });
  assert.equal(counts.contentCount, 1);
  await cadence.recordAttemptOutcome(x.db, { idempotencyKey: work.key, token: work.token, outcome: 'smoked' });
  await cadence.recordAttemptOutcome(x.db, { idempotencyKey: work.key, token: work.token, outcome: 'consumed', observe });
  await cadence.recordAttemptOutcome(x.db, { idempotencyKey: work.key, token: work.token, outcome: 'consumed', observe });
  assert.equal((await cadence.countCurrentWeek(x.db, { target: 'test', weekStart: WEEK, observe })).contentCount, 1);
  await assert.rejects(x.cli(['held-close', '--submission', String(work.id), '--reason', 'held-rolled-back']), /refuses published/);
});

test('capture time does not change evidence fingerprint; six-hour admission TTL stays enforced', async (t) => {
  const x = await fixture(t);
  const work = await x.make();
  const live = await store.readLive(x.db);
  const records = (name) => live.datasets[name].records;
  const input = { topic: work.pack.topic, businesses: records('businesses'), posts: records('posts'), services: records('services'), topics: records('topics') };
  const fresh = buildSourcePack({ ...input, now: at(2) }).pack;
  assert.equal(fresh.fingerprint, work.pack.fingerprint);
  assert.notEqual(fresh.generatedAt, work.pack.generatedAt);
  assert.ok(verifySourcePack(work.pack, { ...input, now: at(2), maxAgeMs: 6 * 3600000 }).errors.includes('stale-generated-at'));
  assert.equal(verifySourcePack(fresh, { ...input, now: at(2), maxAgeMs: 6 * 3600000 }).ok, true);
});

test('planned date mismatch refuses admission; gate rejection terminalizes held attempt', async (t) => {
  const x = await fixture(t);
  const work = await x.make();
  const file = path.join(work.dir, 'post.json');
  fs.writeFileSync(file, JSON.stringify({ ...work.post, publishedAt: at(0).toISOString().slice(0, 10) }));
  await assert.rejects(x.cli(work.args), /real-publish-date/);
  assert.equal((await x.db.query('select submission_id from content.cadence_attempts where idempotency_key=$1', [work.key])).rows[0].submission_id, null);
  fs.writeFileSync(file, JSON.stringify(work.post));
  x.verdict({ overall: 7, findings: [{ severity: 'high', path: 'data/businesses.json#unrelated', note: 'unsupported claim outside candidate' }] });
  const refused = await x.cli(work.args);
  assert.equal(refused.result.state, 'blocked');
  assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
  assert.equal((await cadence.consumedFingerprints(x.db, { target: 'test' })).length, 0);
});

test('concurrent different held releases reconcile one remaining deficit under the publication lock', async (t) => {
  const x = await fixture(t);
  const first = await x.prepare(await x.make());
  const second = await x.prepare(await x.make({ slot: 2, topic: 'Food and Drink' }));
  const post = (await store.getSubmission(x.db, first.id)).rounds[0].items[0].payload;
  await publishDirect(x.db, { kind: 'blog', idempotencyKey: 'prior-output', items: [{ dataset: 'posts', key: 'prior-output', payload: { ...post, slug: 'prior-output', title: 'Prior output' } }] });
  x.now(at(2));
  const results = await Promise.allSettled([x.release(first), x.release(second)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && /target already met/.test(r.reason.message)).length, 1);
  const states = await Promise.all([first, second].map(async (work) => (await store.getSubmission(x.db, work.id)).submission.state));
  assert.deepEqual(states.sort(), ['prepared', 'published']);
});

for (const phase of ['held:inserted', 'recordRound:go', 'held:prepared', 'held:pre-commit', 'publishSubmission']) {
  test(`fault ${phase}: held resume retains one review/publication identity`, async (t) => {
    const x = await fixture(t);
    const work = await x.make();
    if (['held:pre-commit', 'publishSubmission'].includes(phase)) {
      await x.prepare(work);
      x.now(at(2));
      x.crash(phase);
      await assert.rejects(x.release(work), new RegExp(`fault:${phase}`));
      const state = await store.getSubmission(x.db, work.id);
      assert.equal(state.submission.state, phase === 'publishSubmission' ? 'published' : 'prepared');
      assert.equal((await x.release(work)).exitCode, 0);
    } else {
      x.crash(phase);
      await assert.rejects(x.cli(work.args), new RegExp(`fault:${phase}`));
      const attempt = (await x.db.query('select submission_id from content.cadence_attempts where idempotency_key=$1', [work.key])).rows[0];
      work.id = Number(attempt.submission_id);
      assert.ok(work.id, 'atomic attempt attachment survives insert fault');
      assert.equal((await fetch(`${x.site.origin}/blog/${work.slug}`)).status, 404);
      const resumed = await x.cli(['prepare', '--submission', String(work.id)]);
      assert.equal(resumed.result.state, 'prepared');
      x.now(at(2));
      assert.equal((await x.release(work)).exitCode, 0);
    }
    const state = await store.getSubmission(x.db, work.id);
    assert.equal(state.submission.state, 'published');
    assert.equal(state.rounds.length, 1);
    assert.equal((await x.db.query('select count(*)::int as n from content.revisions where submission_id=$1 and published_at is not null', [work.id])).rows[0].n, 1);
  });
}

test('missed Wednesday closes; Sunday/next Monday expiry and rollback do not consume; fresh new-week intent succeeds', async (t) => {
  const x = await fixture(t);
  const wed = await x.prepare(await x.make());
  x.now(at(6));
  assert.equal((await x.release(wed)).result.decision, 'held-expired');
  assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
  assert.equal((await cadence.consumedFingerprints(x.db, { target: 'test' })).length, 0);
  x.now(at(0));
  const sun = await x.prepare(await x.make({ slot: 2, topic: 'Food and Drink', release: at(6) }));
  const next = at(7);
  const expired = await cadence.expireHeld(x.db, { target: 'test', now: next, actor: 'uat:expiry' });
  assert.equal(expired[0].submissionId, sun.id);
  assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
  x.now(next);
  const week = cadence.weekStartUtc(next);
  const fresh = await x.prepare(await x.make({ week, release: at(2, week), slug: 'held-fresh-week' }));
  assert.equal(fresh.pack.fingerprint, wed.pack.fingerprint);
  assert.notEqual(fresh.pack.generatedAt, wed.pack.generatedAt);
  assert.equal((await x.cli(['held-close', '--submission', String(fresh.id), '--reason', 'held-rolled-back'])).result.existing, false);
  assert.equal((await x.cli(['held-close', '--submission', String(fresh.id), '--reason', 'held-rolled-back'])).result.existing, true);
  assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
  // The forward schema remains: a compatible ordinary binary still publishes.
  assert.equal((await x.cli(['cadence', 'preflight'])).result.ready, true);
  const biz = (await store.readLive(x.db)).datasets.businesses.records[0];
  // Execute the actual #277 pre-held store against the retained forward schema.
  const oldSource = execFileSync('git', ['show', '9a7034394420af99041dffc7c380d35e8d39f15e:scripts/content/store.mjs'], { encoding: 'utf8' })
    .replaceAll(/'\.\/(canonical|validate|db|validation-error)\.mjs'/g, (_, file) => `'${pathToFileURL(path.join(ROOT, 'scripts/content', `${file}.mjs`)).href}'`);
  const oldStore = await import(`data:text/javascript;base64,${Buffer.from(oldSource).toString('base64')}`);
  const ordinary = await oldStore.createSubmission(x.db, { kind: 'manual', target: 'test', actor: 'rollback-proof', idempotencyKey: 'compatible-rollback-ordinary',
    items: [{ dataset: 'businesses', key: 'rollback-proof', payload: { ...biz, slug: 'rollback-proof', name: 'Rollback proof' } }] });
  const { token } = await oldStore.claimSubmission(x.db, ordinary.submissionId, { owner: 'rollback-proof' });
  const vector = (await x.db.query('select * from content.round_items where submission_id=$1 and round=0', [ordinary.submissionId])).rows;
  await oldStore.recordRound(x.db, ordinary.submissionId, token, { round: 0, candidateDigest: candidateDigest(vector), contentSha: 'a'.repeat(40), overall: 8.5, passed: true, blockingCount: 0, decision: 'go' });
  assert.ok((await oldStore.publishSubmission(x.db, ordinary.submissionId, token)).liveSeq);
  assert.equal((await oldStore.readLive(x.db)).datasets.businesses.records.some((b) => b.slug === 'rollback-proof'), true);
});

test('operator close accepts stuck preparing and refuses a wrong target', async (t) => {
  const x = await fixture(t);
  const work = await x.make();
  x.crash('held:inserted');
  await assert.rejects(x.cli(work.args), /fault/);
  const pending = await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' });
  const id = Number(pending[0].submission_id);
  await assert.rejects(store.closeHeld(x.db, { target: 'staging', submissionId: id, actor: 'test', reason: 'held-rolled-back' }), /invalid held close/);
  assert.equal((await x.cli(['held-close', '--submission', String(id), '--reason', 'held-cancelled'])).result.state, 'rejected');
  assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
});

test('admission refuses the same intent held in the other slot', async (t) => {
  const x = await fixture(t);
  await x.prepare(await x.make());
  const duplicate = await x.make({ slot: 2, topic: 'Dinner Spots', slug: 'duplicate-held-intent' });
  const before = (await store.readLive(x.db)).snapshot_id;
  await assert.rejects(x.cli(duplicate.args), /held intent occupied/);
  assert.equal((await x.db.query('select submission_id from content.cadence_attempts where idempotency_key=$1', [duplicate.key])).rows[0].submission_id, null);
  assert.equal((await x.db.query("select count(*)::int as n from content.submissions where state in ('preparing','prepared')")).rows[0].n, 1);
  assert.equal((await store.readLive(x.db)).snapshot_id, before);
});

test('admission refuses a held prepare when two blogs are already published this week', async (t) => {
  const x = await fixture(t);
  const work = await x.make();
  const post = (await store.readLive(x.db)).datasets.posts.records.find((post) => post.category !== 'news');
  for (const slug of ['week-output-one', 'week-output-two']) {
    await publishDirect(x.db, { kind: 'blog', idempotencyKey: slug, items: [{ dataset: 'posts', key: slug, payload: { ...post, slug, title: slug } }] });
  }
  const before = (await store.readLive(x.db)).snapshot_id;
  await assert.rejects(x.cli(work.args), /weekly blog target already occupied/);
  assert.equal((await x.db.query('select submission_id from content.cadence_attempts where idempotency_key=$1', [work.key])).rows[0].submission_id, null);
  assert.equal((await x.db.query("select count(*)::int as n from content.submissions where state in ('preparing','prepared')")).rows[0].n, 0);
  assert.equal((await store.readLive(x.db)).snapshot_id, before);
});

for (const outcome of ['failed-before-submit', 'rejected', 'blocked', 'error']) {
  test(`operator close preserves an existing cadence ${outcome} outcome on never-public held work`, async (t) => {
    const x = await fixture(t);
    const work = await x.prepare(await x.make());
    await x.cli(['cadence', 'outcome', '--idempotency-key', work.key, '--token', work.token, '--outcome', outcome]);
    const before = (await x.db.query('select * from content.cadence_attempts where idempotency_key=$1', [work.key])).rows[0];
    const slotBefore = (await x.cli(['cadence', 'status', '--week-start', WEEK])).result.slots[0];
    const closed = await x.cli(['held-close', '--submission', String(work.id), '--reason', 'held-rolled-back']);
    assert.equal(closed.result.decision, 'held-rolled-back');
    assert.deepEqual((await x.db.query('select * from content.cadence_attempts where idempotency_key=$1', [work.key])).rows[0], before, 'existing terminal outcome/timestamps are immutable audit evidence');
    assert.equal((await x.cli(['held-close', '--submission', String(work.id), '--reason', 'held-rolled-back'])).result.existing, true);
    assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
    assert.deepEqual(await cadence.consumedFingerprints(x.db, { target: 'test' }), []);
    const slot = (await x.cli(['cadence', 'status', '--week-start', WEEK])).result.slots[0];
    assert.deepEqual(slot, slotBefore, 'already-terminal closure must not change any reservation');
    assert.equal((await fetch(`${x.site.origin}/blog/${work.slug}`)).status, 404);
  });
}

test('closing an already-terminal held attempt preserves a newer reservation before recordAttempt', async (t) => {
  const x = await fixture(t);
  const work = await x.prepare(await x.make());
  await x.cli(['cadence', 'outcome', '--idempotency-key', work.key, '--token', work.token, '--outcome', 'error']);
  await cadence.releaseSlot(x.db, work.ref, work.token);
  const other = await cadence.reserveSlot(x.db, { ...work.ref, owner: 'new-claimant' });
  const before = (await x.db.query('select * from content.cadence_slots where target=$1 and week_start_utc=$2 and lane=$3 and slot_number=$4', ['test', WEEK, 'content', 1])).rows[0];
  await x.cli(['held-close', '--submission', String(work.id), '--reason', 'held-rolled-back']);
  assert.deepEqual((await x.db.query('select * from content.cadence_slots where target=$1 and week_start_utc=$2 and lane=$3 and slot_number=$4', ['test', WEEK, 'content', 1])).rows[0], before);
  await cadence.renewSlot(x.db, work.ref, other.token);
});

test('expiry closes a preparing row with an already-failed attempt and continues through remaining holds', async (t) => {
  const x = await fixture(t);
  const first = await x.make();
  x.crash('held:inserted');
  await assert.rejects(x.cli(first.args), /fault:held:inserted/);
  first.id = (await x.cli(['lookup', '--idempotency-key', first.key])).result.submissionId;
  const second = await x.prepare(await x.make({ slot: 2, topic: 'Food and Drink' }));
  await x.cli(['cadence', 'outcome', '--idempotency-key', first.key, '--token', first.token, '--outcome', 'error']);
  const before = (await x.db.query('select * from content.cadence_attempts where idempotency_key=$1', [first.key])).rows[0];
  const expire = () => cadence.expireHeld(x.db, { target: 'test', now: at(3), actor: 'uat:expiry' });
  assert.deepEqual((await expire()).map((r) => [r.submissionId, r.decision]), [[first.id, 'held-expired'], [second.id, 'held-expired']]);
  assert.deepEqual(await expire(), [], 'repeat expiry cannot wedge on the previously failed attempt');
  assert.deepEqual((await x.db.query('select * from content.cadence_attempts where idempotency_key=$1', [first.key])).rows[0], before);
  assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
  assert.deepEqual(await cadence.consumedFingerprints(x.db, { target: 'test' }), []);
});

for (const state of ['preparing', 'prepared']) {
  test(`generic gate expires ${state} work after its date before refusing held mode`, async (t) => {
    const x = await fixture(t);
    const work = await x.make();
    if (state === 'prepared') await x.prepare(work);
    else {
      x.crash('held:inserted');
      await assert.rejects(x.cli(work.args), /fault:held:inserted/);
      work.id = (await x.cli(['lookup', '--idempotency-key', work.key])).result.submissionId;
    }
    await assert.rejects(x.cli(['gate', '--submission', String(work.id)]), /held submission requires prepare\/release/);
    x.now(at(3));
    const result = await x.cli(['gate', '--submission', String(work.id)]);
    assert.equal(result.exitCode, 2);
    assert.equal(result.result.state, 'rejected');
    assert.equal(result.result.decision, 'held-expired');
    assert.equal((await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' })).length, 0);
    assert.equal((await x.cli(['cadence', 'preflight'])).result.ready, true);
    assert.equal((await fetch(`${x.site.origin}/blog/${work.slug}`)).status, 404);
  });
}

for (const outcome of ['repair', 'error', 'validation']) {
  test(`preparing ${outcome} transition retains private revisions and terminal ownership`, async (t) => {
    const x = await fixture(t);
    const work = await x.make();
    x.crash('held:inserted');
    await assert.rejects(x.cli(work.args), /fault/);
    work.id = (await x.cli(['lookup', '--idempotency-key', work.key])).result.submissionId;
    const initial = await store.getSubmission(x.db, work.id);
    assert.equal(initial.submission.state, 'preparing');
    if (outcome === 'validation') {
      const live = await store.readLive(x.db);
      const source = live.datasets.businesses.records.find((b) => b.slug === work.pack.sources[0].id);
      await publishDirect(x.db, { kind: 'manual', idempotencyKey: 'prepare-source-change', items: [{ dataset: 'businesses', key: source.slug,
        expectedLiveRev: live.datasets.businesses.entries[source.slug].rev, payload: { ...source, description: 'Changed source before review.' } }] });
      const result = await x.cli(['prepare', '--submission', String(work.id)]);
      assert.equal(result.result.state, 'rejected');
      assert.equal(result.result.decision, 'validation');
    } else {
      const post = initial.rounds[0].items[0].payload;
      const script = { reviews: [{ overall: 7, findings: [{ severity: 'high', path: `data/posts.json#${work.slug}`, note: 'answer block overstates coverage' }] },
        { overall: 8.5, findings: [] }],
        ...(outcome === 'repair' ? { fixes: [{ files: [{ file: 'data/posts.json', records: [{ key: work.slug,
          record: { ...post, answerBlock: 'Several places are listed in the Liberty Village directory.' } }] }], reason: 'neutral wording' }] } : {}) };
      const file = path.join(x.root, 'repair.json');
      fs.writeFileSync(file, JSON.stringify(script));
      const result = await x.cli(['prepare', '--submission', String(work.id), '--script', file]);
      assert.equal(result.result.state, outcome === 'repair' ? 'prepared' : 'error');
      const current = await store.getSubmission(x.db, work.id);
      assert.equal(current.rounds.length, outcome === 'repair' ? 2 : 1);
      assert.equal(current.submission.repairs, outcome === 'repair' ? 1 : 0);
    }
    assert.equal((await fetch(`${x.site.origin}/blog/${work.slug}`)).status, 404);
    const unresolved = await cadence.unresolvedAttempts(x.db, { target: 'test', lane: 'content' });
    assert.equal(unresolved.length, outcome === 'repair' ? 1 : 0);
    if (outcome === 'repair') {
      x.now(at(2));
      assert.equal((await x.release(work)).exitCode, 0);
      assert.equal((await store.getSubmission(x.db, work.id)).items[0].published_rev, 2);
    }
  });
}

test('two held slots; concurrent release serializes; target met prevents an extra release', async (t) => {
  const x = await fixture(t);
  const one = await x.prepare(await x.make());
  const two = await x.prepare(await x.make({ slot: 2, topic: 'Food and Drink' }));
  await assert.rejects(x.make({ slot: 3, topic: 'Dinner Spots' }).then(x.prepare), /schedule/);
  x.now(at(2));
  const results = await Promise.all([x.release(one), x.release(one)]);
  assert.ok(results.some((r) => r.result.state === 'published'));
  assert.equal((await x.db.query('select count(*)::int as n from content.revisions where submission_id=$1 and published_at is not null', [one.id])).rows[0].n, 1);
  // An unrelated valid publication has filled the remaining deficit.
  const unrelated = { ...one.post, slug: 'unrelated-output', title: 'Unrelated output', image: (await store.getSubmission(x.db, one.id)).rounds[0].items[0].payload.image };
  await publishDirect(x.db, { kind: 'blog', idempotencyKey: 'unrelated', items: [{ dataset: 'posts', key: unrelated.slug, payload: unrelated }] });
  await assert.rejects(x.release(two), /target already met/);
  assert.equal((await store.getSubmission(x.db, two.id)).submission.state, 'prepared');
});

for (const change of ['source', 'image', 'policy', 'wrong-token', 'wrong-week', 'date']) {
  test(`release refuses ${change} change without public mutation`, async (t) => {
    const x = await fixture(t);
    const work = await x.prepare(await x.make());
    x.now(at(2));
    if (change === 'source') {
      const snapshot = await store.readLive(x.db);
      const source = snapshot.datasets.businesses.records.find((b) => b.slug === work.pack.sources[0].id);
      await publishDirect(x.db, { kind: 'manual', idempotencyKey: 'source-change', items: [{ dataset: 'businesses', key: source.slug, expectedLiveRev: snapshot.datasets.businesses.entries[source.slug].rev, payload: { ...source, description: 'Changed current source claims.' } }] });
    }
    if (change === 'image') {
      const image = (await store.getSubmission(x.db, work.id)).rounds[0].items[0].payload.image;
      await x.db.query('update content.assets set bytes=$2 where path=$1', [image, Buffer.from('changed')]);
    }
    if (change === 'policy') {
      const prior = process.env.LINT_MODE;
      process.env.LINT_MODE = prior === 'warn' ? 'fail' : 'warn';
      try { await assert.rejects(x.release(work), /approval changed/); }
      finally { if (prior === undefined) delete process.env.LINT_MODE; else process.env.LINT_MODE = prior; }
      assert.equal((await store.getSubmission(x.db, work.id)).submission.state, 'prepared');
      return;
    }
    if (change === 'wrong-token') work.token = '00000000-0000-0000-0000-000000000000';
    if (change === 'wrong-week') x.now(at(7));
    if (change === 'date') x.now(at(6));
    if (['wrong-week', 'date'].includes(change)) assert.equal((await x.release(work)).result.decision, 'held-expired');
    else await assert.rejects(x.release(work), /held source changed|held image changed|lease-lost|held revalidation/);
    assert.equal((await fetch(`${x.site.origin}/blog/${work.slug}`)).status, 404);
    assert.equal((await x.db.query('select live_rev from content.entries where dataset=\'posts\' and key=$1', [work.slug])).rows[0].live_rev, null);
  });
}

test('released smoke failure compensates only that post and never counts', async (t) => {
  const x = await fixture(t);
  const work = await x.prepare(await x.make());
  x.site.state.breakRoutes = [`/blog/${work.slug}`];
  x.now(at(2));
  const result = await x.release(work);
  assert.equal(result.result.state, 'compensated');
  assert.equal((await store.readLive(x.db)).datasets.posts.records.some((p) => p.slug === work.slug), false);
  const observe = await cadence.createAliasObserver({ siteUrl: x.site.origin });
  assert.equal((await cadence.countCurrentWeek(x.db, { target: 'test', weekStart: WEEK, observe })).contentCount, 0);
  await assert.rejects(x.cli(['held-close', '--submission', String(work.id), '--reason', 'held-rolled-back']), /refuses published/);
  await cadence.recordAttemptOutcome(x.db, { idempotencyKey: work.key, token: work.token, outcome: 'rejected' });
  assert.ok((await cadence.consumedFingerprints(x.db, { target: 'test' })).includes('dinner spots'), 'once-public compensated intent cannot be blindly recycled');
});
