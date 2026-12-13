// Trusted blog `submit --source-pack`: bounded read, re-verification against the
// live DB export, cadence-attempt digest binding, immutable context on replay; the
// gate hands the stored (never scratch) facts to the reviewer and the fixer.
import './fixtures/agent-sdk-mock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GATE_MODEL } from '../../scripts/automation/constants.mjs';
import { buildRecordRepairPlan } from '../../scripts/automation/record-repair.mjs';
import { buildSourcePack, canonicalJson } from '../../scripts/automation/blog-source-pack.mjs';
import * as cadence from '../../scripts/content/cadence.mjs';
import * as store from '../../scripts/content/store.mjs';
import { BLOG_SOURCE_PACK_MAX_BYTES, blogDraftBindingErrors, submitContent } from '../../scripts/content/submit.mjs';
import { baselineFile, hasTestDb, seededDb } from './fixtures/content-db.mjs';

const { gateContent, blogPackEvidence } = await import('../../scripts/content/gate.mjs');
const skip = !hasTestDb && 'CONTENT_TEST_DATABASE_URL not set';
const jpeg = (label) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`hero:${label}`)]);

// A draft the pack grounds: names every pack record with its directory link.
function blogPost(slug, pack) {
  const day = new Date().toISOString().slice(0, 10);
  return {
    slug, title: `${pack?.topic ?? 'Brunch Spots'} notes ${slug.slice(-4)}`, description: 'A short guide to weekend brunch in the neighbourhood.',
    content: `## Where to go\n\n${(pack?.sources ?? []).map((source) => `[${source.name}](/directory/${source.id}) is listed in the Liberty Village directory.`).join('\n\n')}\n`,
    publishedAt: day, updatedAt: day, category: 'lifestyle', tags: ['brunch', 'food', 'liberty village', 'weekend'],
    answerBlock: 'Several Liberty Village spots serve weekend brunch.',
    faqs: [1, 2, 3, 4].map((n) => ({ question: `Question ${n}?`, answer: `Answer ${n}.` })),
    image: `/images/blog/${slug}.jpg`, relatedServices: [], relatedTopics: [], relatedPosts: [], keyTakeaways: ['One', 'Two', 'Three', 'Four'], author: 'LibertyVillage.co',
  };
}

async function livePack(db, topic, now = new Date()) {
  const snapshot = await store.readLive(db);
  const records = (name) => snapshot.datasets[name].records;
  const built = buildSourcePack({ topic, businesses: records('businesses'), posts: records('posts'), services: records('services'), topics: records('topics'), now });
  assert.ok(built.ok, `pack for ${topic}: ${built.reason}`);
  return built.pack;
}

function packFile(pack) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-'));
  const file = path.join(dir, 'pack.json');
  fs.writeFileSync(file, typeof pack === 'string' ? pack : `${canonicalJson(pack)}\n`);
  return file;
}

async function submitBlog(db, { key, suffix, sourcePack, kind = 'blog', pack, post: override }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-ws-'));
  const post = { ...blogPost(`liberty-village-brunch-notes-${suffix}`, pack), ...override };
  fs.mkdirSync(path.join(root, 'public/images/blog'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', post.image.slice(1)), jpeg(suffix));
  const recordFile = path.join(root, 'post.json');
  fs.writeFileSync(recordFile, JSON.stringify(post));
  return submitContent(db, { kind, idempotencyKey: key, actor: 'uat:pack', root, recordFile, dataset: 'posts', baseline: await baselineFile(db), sourcePack }, { checkout: root });
}

const storedContext = async (db, id) => (await db.query('select context from content.submissions where id=$1', [id])).rows[0].context;

test('blog --source-pack: verified facts stored in context; replay keeps the ORIGINAL context', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    const first = await submitBlog(db, { key: 'pack-replay', suffix: 'aaaa', sourcePack: packFile(pack), pack });
    assert.equal(first.exitCode, 0);
    const context = await storedContext(db, first.result.submissionId);
    assert.equal(context.sourcePack.fingerprint, pack.fingerprint);
    assert.equal(context.sourcePack.sha256, createHash('sha256').update(canonicalJson(pack)).digest('hex'));
    assert.deepEqual(context.sourcePack.sources.map((source) => source.id), pack.sources.map((source) => source.id));
    assert.ok(context.sourcePack.sources.every((source) => source.claims.every((claim) => claim.verbatim.length <= 600)), 'facts are bounded');
    const { pack: stored, ...facts } = context.sourcePack;
    assert.ok(JSON.stringify(facts).length <= 48000, 'facts are bounded');
    assert.deepEqual(stored, pack, 'the full verified pack is stored for per-round re-binding');
    const other = await livePack(db, 'Food and Drink');
    assert.notEqual(other.fingerprint, pack.fingerprint);
    const replay = await submitBlog(db, { key: 'pack-replay', suffix: 'aaaa', sourcePack: packFile(other), pack });
    assert.equal(replay.result.submissionId, first.result.submissionId);
    assert.equal(replay.result.existing, true);
    assert.deepEqual(await storedContext(db, first.result.submissionId), context, 'context is immutable on idempotent replay');
    const plain = await submitBlog(db, { key: 'no-pack', suffix: 'bbbb', pack });
    assert.equal((await storedContext(db, plain.result.submissionId)).sourcePack, undefined, 'blog without a pack keeps the legacy context');
  } finally { await close(); }
});

test('blog --source-pack refusals: tampered, stale, oversized, symlinked, wrong kind, cadence digest mismatch', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    const tampered = { ...pack, sources: pack.sources.map((source, index) => index ? source : { ...source, claims: [{ claim: 'hours', field: 'hours', verbatim: 'Open 24 hours' }] }) };
    await assert.rejects(submitBlog(db, { key: 'tampered', suffix: 'cccc', sourcePack: packFile(tampered), pack }), /blog source pack failed verification: .*invalid-(?:fingerprint|claims)/);
    const stale = await livePack(db, 'Brunch Spots', new Date(Date.now() - 7 * 3600_000));
    await assert.rejects(submitBlog(db, { key: 'stale', suffix: 'dddd', sourcePack: packFile(stale), pack }), /stale-generated-at/);
    await assert.rejects(submitBlog(db, { key: 'huge', suffix: 'eeee', sourcePack: packFile(' '.repeat(BLOG_SOURCE_PACK_MAX_BYTES + 1)), pack }), /bounded regular file/);
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-link-')), 'pack.json');
    fs.symlinkSync(packFile(pack), link);
    await assert.rejects(submitBlog(db, { key: 'link', suffix: 'ffff', sourcePack: link, pack }), /blog source pack unreadable/);
    await assert.rejects(submitBlog(db, { key: 'manual-pack', suffix: 'gggg', kind: 'manual', sourcePack: packFile(pack), pack }), /only for blog/);
    await assert.rejects(submitBlog(db, { key: 'cadence:orphan', suffix: 'hhhh', sourcePack: packFile(pack), pack }), /does not match its cadence attempt/);
    const weekStart = cadence.weekStartUtc(new Date());
    const slotRef = { target: 'test', weekStart, lane: 'content', slotNumber: 1 };
    const { token } = await cadence.reserveSlot(db, { ...slotRef, owner: 'uat' });
    const wrong = await cadence.recordAttempt(db, { slotRef, token, intentFingerprint: 'brunch spot', topicKey: 't', sourcePackDigest: 'f'.repeat(64) });
    await assert.rejects(submitBlog(db, { key: wrong.idempotencyKey, suffix: 'iiii', sourcePack: packFile(pack), pack }), /does not match its cadence attempt/);
    await cadence.recordAttemptOutcome(db, { idempotencyKey: wrong.idempotencyKey, token, outcome: 'failed-before-submit' });
    const right = await cadence.recordAttempt(db, { slotRef, token, intentFingerprint: 'brunch spot 2', topicKey: 't2', sourcePackDigest: pack.fingerprint });
    const ok = await submitBlog(db, { key: right.idempotencyKey, suffix: 'jjjj', sourcePack: packFile(pack), pack });
    assert.ok(ok.result.submissionId, 'cadence attempt with the matching digest is accepted');
    assert.equal((await db.query("select count(*)::int as n from content.submissions where kind='blog'")).rows[0].n, 1, 'no refused submit wrote a row');
  } finally { await close(); }
});

test('gate: reviewer AND fixer receive the bounded stored pack facts; fixer references include the cited records', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    const submitted = await submitBlog(db, { key: 'pack-gate', suffix: 'kkkk', sourcePack: packFile(pack), pack });
    const id = submitted.result.submissionId;
    const { items } = await store.getSubmission(db, id);
    const key = items[0].key;
    const seen = { reviews: [], fixes: [] };
    const finding = { severity: 'high', path: `data/posts.json#${key}`, note: 'answer block overstates coverage' };
    await gateContent(db, { submission: id, actor: 'uat:pack' }, {
      env: { SLACK_WEBHOOK_URL: 'http://127.0.0.1:9/slack' }, checkout: fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-checkout-')),
      deps: {
        fetchImpl: async () => new Response('ok', { status: 200 }),
        review: async ({ evidence, contentSha }) => {
          seen.reviews.push(evidence);
          return seen.reviews.length === 1
            ? { overall: 7, findings: [finding], model: GATE_MODEL, commit_sha: contentSha }
            : { overall: 5, findings: [{ ...finding, severity: 'critical', note: 'still unsupported' }], model: GATE_MODEL, commit_sha: contentSha };
        },
        fix: async (args) => {
          seen.fixes.push({ evidence: args.evidence, references: args.references.map((record) => record.slug) });
          const record = args.payload[0].records[0];
          return { check: args.validate(buildRecordRepairPlan({ files: [{ file: 'data/posts.json', records: [{ key, record: { ...record, answerBlock: 'Some Liberty Village spots serve weekend brunch.' } }] }], reason: 'soften' })) };
        },
      },
    });
    assert.ok(seen.reviews.length >= 1 && seen.fixes.length >= 1, 'review and fixer both ran');
    const expected = blogPackEvidence(await storedContext(db, id));
    assert.equal(expected.sourcePack.fingerprint, pack.fingerprint);
    for (const evidence of seen.reviews) assert.deepEqual(evidence, expected, 'review evidence = stored facts');
    for (const fix of seen.fixes) {
      assert.deepEqual(fix.evidence, expected, 'fixer evidence = stored facts');
      for (const source of pack.sources) assert.ok(fix.references.includes(source.id), `fixer references include ${source.id}`);
    }
    assert.ok(JSON.stringify(expected).length <= 48000);
    const { submission } = await store.getSubmission(db, id);
    assert.equal(submission.state, 'blocked', 'thresholds unchanged: no publication below 8');
  } finally { await close(); }
});

test('blogPackEvidence re-bounds stored facts and ignores contexts without a pack', () => {
  assert.equal(blogPackEvidence({ now: 'x' }), null);
  const long = 'x'.repeat(5000);
  const evidence = blogPackEvidence({ sourcePack: { fingerprint: 'a'.repeat(64), topic: long, sources: Array.from({ length: 20 }, (_, i) => ({ id: `b${i}`, name: long, claims: Array.from({ length: 20 }, () => ({ field: 'description', verbatim: long })) })) } });
  assert.equal(evidence.sourcePack.sources.length, 12);
  assert.equal(evidence.sourcePack.topic.length, 300);
  assert.ok(evidence.sourcePack.sources.every((source) => source.claims.length === 12 && source.claims.every((claim) => claim.verbatim.length === 600)));
});

test('F2 submit refuses a valid pack next to an unrelated draft', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    const unrelated = { title: 'Ten things to do downtown', content: '## Downtown\n\nThere is plenty to do in the city.\n' };
    await assert.rejects(submitBlog(db, { key: 'unrelated', suffix: 'llll', sourcePack: packFile(pack), pack, post: unrelated }), /blog draft is not bound to its source pack: .*(no-attributed-business|draft-changed-topic)/);
    const extra = { content: `${blogPost('x', pack).content}\n[Burger Drops](/directory/burger-drops) is also nearby.\n` };
    await assert.rejects(submitBlog(db, { key: 'outside', suffix: 'mmmm', sourcePack: packFile(pack), pack, post: extra }), /business-outside-pack:burger-drops/);
    assert.equal((await db.query("select count(*)::int as n from content.submissions where kind='blog'")).rows[0].n, 0);
  } finally { await close(); }
});

test('F2 gate re-binds every round to the stored pack: a draft outside its pack is rejected at g1', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    // NODO supports dinner. It no longer qualifies merely by matching "spots".
    const pack = await livePack(db, 'Dinner Spots');
    assert.ok(pack.sources.some(source => source.id === 'nodo-liberty-village'));
    const submitted = await submitBlog(db, { key: 'rebind', suffix: 'nnnn', sourcePack: packFile(pack), pack });
    const id = submitted.result.submissionId;
    // The replacement pack must actually exclude a business the draft names.
    const other = await livePack(db, 'Food and Drink');
    assert.ok(!other.sources.some(source => source.id === 'nodo-liberty-village'));
    await db.query("update content.submissions set context = jsonb_set(context::jsonb, '{sourcePack,pack}', $2::jsonb)::json where id=$1", [id, JSON.stringify(other)]);
    let reviews = 0;
    await gateContent(db, { submission: id, actor: 'uat:pack' }, { env: { SLACK_WEBHOOK_URL: 'http://127.0.0.1:9/slack' }, checkout: fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-checkout-')),
      deps: { fetchImpl: async () => new Response('ok', { status: 200 }), review: async () => { reviews += 1; throw new Error('must not review an unbound draft'); } } });
    const { submission, rounds } = await store.getSubmission(db, id);
    assert.equal(reviews, 0);
    assert.equal(submission.state, 'rejected');
    assert.equal(rounds[0].decision, 'validation');
    assert.match(JSON.stringify(rounds[0].lint), /not bound to its source pack: .*business-outside-pack:nodo-liberty-village/);
  } finally { await close(); }
});

test('F2 a repair that unbinds the draft from its pack is refused by the repair validator', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    const submitted = await submitBlog(db, { key: 'repair-unbind', suffix: 'oooo', sourcePack: packFile(pack), pack });
    const id = submitted.result.submissionId;
    const key = (await store.getSubmission(db, id)).items[0].key;
    const checks = [];
    await gateContent(db, { submission: id, actor: 'uat:pack' }, { env: { SLACK_WEBHOOK_URL: 'http://127.0.0.1:9/slack' }, checkout: fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-checkout-')),
      deps: {
        fetchImpl: async () => new Response('ok', { status: 200 }),
        review: async ({ contentSha }) => ({ overall: 7, findings: [{ severity: 'high', path: `data/posts.json#${key}`, note: 'overstated' }], model: GATE_MODEL, commit_sha: contentSha }),
        fix: async (args) => {
          const record = args.payload[0].records[0];
          const check = args.validate(buildRecordRepairPlan({ files: [{ file: 'data/posts.json', records: [{ key, record: { ...record, content: '## Downtown\n\nThere is plenty to do in the city.\n' } }] }], reason: 'generic filler' }));
          checks.push(check);
          if (!check.ok) throw new Error('invalid repair plan');
          return { check };
        },
      } });
    assert.ok(checks.length >= 1 && checks.every((check) => !check.ok));
    assert.match(checks[0].errors.join(' '), /not bound to its source pack: .*no-attributed-business/);
    const { submission, rounds } = await store.getSubmission(db, id);
    assert.notEqual(submission.state, 'published');
    assert.equal(rounds.length, 1, 'no repair round was written');
  } finally { await close(); }
});

test('R1 gate fails closed when a pack-bound blog has sourcePack facts but no stored pack (g1 rejected; repair validator refuses)', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    const dropPack = (id) => db.query("update content.submissions set context = (context::jsonb #- '{sourcePack,pack}')::json where id=$1", [id]);
    const env = { SLACK_WEBHOOK_URL: 'http://127.0.0.1:9/slack' };
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-pack-checkout-'));
    const g1 = (await submitBlog(db, { key: 'no-pack-g1', suffix: 'pppp', sourcePack: packFile(pack), pack })).result.submissionId;
    await dropPack(g1);
    assert.equal((await storedContext(db, g1)).sourcePack.pack, undefined);
    assert.ok((await storedContext(db, g1)).sourcePack.sources.length, 'facts remain');
    await gateContent(db, { submission: g1, actor: 'uat:pack' }, { env, checkout, deps: { fetchImpl: async () => new Response('ok'), review: async () => { throw new Error('must not review'); } } });
    const first = await store.getSubmission(db, g1);
    assert.equal(first.submission.state, 'rejected');
    assert.match(JSON.stringify(first.rounds[0].lint), /missing-stored-pack/);

    // Repair path: the repair decision persists, then the pack disappears before the fixer runs.
    const rp = (await submitBlog(db, { key: 'no-pack-repair', suffix: 'qqqq', sourcePack: packFile(pack), pack })).result.submissionId;
    const key = (await store.getSubmission(db, rp)).items[0].key;
    const verdict = ({ contentSha }) => ({ overall: 7, findings: [{ severity: 'high', path: `data/posts.json#${key}`, note: 'overstated' }], model: GATE_MODEL, commit_sha: contentSha });
    const crash = new Error('crash after repair decision');
    await assert.rejects(gateContent(db, { submission: rp, actor: 'uat:pack' }, { env, checkout, deps: { fetchImpl: async () => new Response('ok'), review: verdict, fix: () => { throw new Error('not yet'); }, onPhase: (phase) => { if (phase === 'recordRound:repair') throw crash; } } }), (error) => error === crash);
    await dropPack(rp);
    const checks = [];
    await gateContent(db, { submission: rp, actor: 'uat:pack' }, { env, checkout, deps: { fetchImpl: async () => new Response('ok'), review: verdict,
      fix: async (args) => {
        const check = args.validate(buildRecordRepairPlan({ files: [{ file: 'data/posts.json', records: [{ key, record: { ...args.payload[0].records[0], answerBlock: 'Some Liberty Village spots serve brunch.' } }] }], reason: 'soften' }));
        checks.push(check);
        if (!check.ok) throw new Error('invalid repair plan');
        return { check };
      } } });
    assert.ok(checks.length >= 1 && checks.every((check) => !check.ok));
    assert.match(checks[0].errors.join(' '), /missing-stored-pack/);
    assert.equal((await store.getSubmission(db, rp)).rounds.length, 1, 'no repair round written');
  } finally { await close(); }
});

test('R1 submit fails closed: cadence blog without --source-pack, and a pack replay whose stored context lacks the pack', { skip }, async () => {
  const { db, close } = await seededDb();
  try {
    const pack = await livePack(db, 'Brunch Spots');
    await assert.rejects(submitBlog(db, { key: 'cadence:no-pack-flag', suffix: 'rrrr', pack }), /cadence blog submit requires --source-pack/);
    const legacy = await submitBlog(db, { key: 'legacy-no-pack', suffix: 'ssss', pack });
    assert.ok(legacy.result.submissionId, 'a non-cadence blog without a pack is still accepted');
    await assert.rejects(submitBlog(db, { key: 'legacy-no-pack', suffix: 'ssss', sourcePack: packFile(pack), pack }), /blog replay lacks its stored source pack/);
  } finally { await close(); }
});

test('R4 binding uses the pack\'s own inventory: unrelated new live topics/services pass; a removed linked topic fails', () => {
  const cafe = (slug, name, n) => ({ slug, name, category: 'Cafe', description: 'Espresso coffee and pastries.', address: `${n} Liberty Street`, hours: 'Mon-Sun 8am-6pm', phone: `416-555-020${n}`, website: `https://${slug}.example` });
  const businesses = [cafe('cafe-one', 'Cafe One', 1), cafe('cafe-two', 'Cafe Two', 2)];
  const now = new Date('2026-09-30T11:00:00.000Z');
  const built = buildSourcePack({ topic: 'Coffee Shops', businesses, posts: [{ slug: 'p1' }], services: [{ slug: 's1' }], topics: [{ slug: 't1' }], now });
  assert.ok(built.ok, built.reason);
  const pack = built.pack;
  const draft = {
    ...blogPost('liberty-village-coffee-shops-notes', pack), title: 'Coffee Shops notes', image: '/images/blog/coffee.jpg',
    relatedTopics: ['t1'], content: `${blogPost('x', pack).content}\nSee the [neighbourhood guide](/guide/t1).\n`,
  };
  const bind = (live) => blogDraftBindingErrors(draft, pack, { live: { businesses, ...live }, imagePaths: ['/images/blog/coffee.jpg'], now: new Date(now.getTime() + 60_000) });
  assert.deepEqual(bind({ posts: [{ slug: 'p1' }], services: [{ slug: 's1' }], topics: [{ slug: 't1' }] }), []);
  assert.deepEqual(bind({ posts: [{ slug: 'p1' }, { slug: 'daily-news' }], services: [{ slug: 's1' }, { slug: 's2' }], topics: [{ slug: 't1' }, { slug: 't2' }] }), [], 'unrelated live additions never unbind the draft');
  const removed = bind({ posts: [{ slug: 'p1' }], services: [{ slug: 's1' }], topics: [] });
  assert.ok(removed.some((error) => /internal-link-not-live:\/guide\/t1/.test(error)), removed.join('; '));
  assert.ok(removed.every((error) => !/stale-internal-inventory/.test(error)), 'inventory comes from the pack, not live');
});
