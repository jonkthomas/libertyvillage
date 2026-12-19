import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { collectRoundup } from '../../scripts/news-pilot/roundup-collect.mjs';
import { runRoundupV2 } from '../../scripts/news-pilot/roundup-v2-run.mjs';
import { reasonRoundupSignals } from '../../scripts/news-pilot/roundup-reason.mjs';
import { writeRoundup } from '../../scripts/news-pilot/roundup-write.mjs';
import { runIgRefetch } from '../../scripts/news-pilot/ig-refetch.mjs';
import { assertRoundupSourceEnv, ROUNDUP_PAID_PROVIDERS, roundupPaidProviderReason } from '../../scripts/content/roundup-mode.mjs';
import { roundupReasonCounts } from '../../scripts/news-pilot/roundup-census.mjs';
import { isoWeekOf, roundupSlug } from '../../scripts/news-pilot/roundup.mjs';

const NOW = '2026-09-29T15:00:00.000Z';
const project = path.resolve(new URL('../..', import.meta.url).pathname);
const scratch = path.join(project, '.pi/scratch/lv-roundup-s4');
function fixture(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'journey-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'public/images/og'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/posts.json'), '[]\n');
  fs.writeFileSync(path.join(root, 'data/businesses.json'), '[]\n');
  fs.writeFileSync(path.join(root, 'public/images/og/og-home.jpg'), 'fixture image');
  return root;
}

const source = { id: 'fixture-events', label: 'Official events', url: 'https://official.example/events',
  parse: 'html-page', identityKind: 'org', tier: 'official', enabled: true };
const events = [
  ['Autumn Market', '70 East Liberty St'], ['Community Fair', '75 Fraser Ave'], ['Open House', '171 East Liberty St'],
];
const page = (i) => `<main><h2>${events[i][0]}</h2><p>Date: October 3, 2026</p><p>Location: ${events[i][1]}, Toronto</p></main>`;

async function edition(t, { n = 3, fresh, tier = 'official', duplicate = false, posts = [], now = NOW, dryRun = true } = {}) {
  const root = fixture(t), run = path.join(root, 'run'), out = path.join(root, 'out');
  fs.writeFileSync(path.join(root, 'data/posts.json'), JSON.stringify(posts));
  const registry = Array.from({ length: Math.max(n, 1) }, (_, i) => ({ ...source, tier,
    id: `fixture-events-${i}`, url: `${source.url}/${i}` }));
  let clock = Date.parse(now);
  const collected = await collectRoundup({ out: run, now, env: {}, sources: registry, watchList: [],
    clock: () => clock, sleep: async (ms) => { clock += ms; },
    fetcher: async (url) => ({ status: 200, body: url.endsWith('/robots.txt') ? 'User-agent: *\nDisallow:\n'
      : n ? page(Number(url.split('/').at(-1))) : '<main></main>' }),
  });
  const forms = collected.signals.map((signal, i) => ({ signalId: signal.signalId, recordId: signal.records[0].recordId,
    subject: events[i][0], what: events[i][0], where_it_happens: events[i][1],
    when: { kind: 'event', date: '2026-10-03' }, item_type: 'event', people: [], risk: {}, verdict: 'core', exclude_reason: null,
    evidence: [{ url: signal.url, recordId: signal.records[0].recordId, subject_quote: events[i][0],
      place_quote: `Location: ${events[i][1]}, Toronto`, date_quote: 'October 3, 2026' }] }));
  if (duplicate && forms.length) forms.push(forms[0]);
  let writes = 0;
  const result = await runRoundupV2({ run, out, root, now, dryRun }, {
    reasoned: { forms }, verifyOptions: { sources: registry, publisherTiers: {},
      fetcher: async (url) => ({ body: fresh ?? page(Number(url.split('/').at(-1))), status: 200 }) },
    write: async (pack) => { writes++; return { draft: { intro: 'Three local events this week.',
      units: pack.units.map((unit) => ({ unitId: unit.identityKey, heading: unit.subject,
        body: `${unit.subject} takes place in Liberty Village on October 3, 2026.` })) }, findings: [], refused: [] }; },
  });
  if (dryRun) assert.equal(fs.readFileSync(path.join(root, 'data/posts.json'), 'utf8'), JSON.stringify(posts));
  return { ...result, root, writes, collected };
}

test('real collection → extraction → verifier → plan → assembly: three official items qualify, dry run writes no content', async (t) => {
  const { result, pack, post, writes } = await edition(t);
  assert.equal(result.decision, 'publish', JSON.stringify(result));
  assert.equal(writes, 1);
  assert.equal(result.published, false);
  assert.equal(pack.units.length, 3);
  assert.equal(post.slug, 'liberty-village-news-week-2026-w40');
  assert.equal(new Set(post.roundupCoverage.keys).size, 3);
  assert.equal(result.receipt.editionId, '2026-W40');
  assert.deepEqual(result.receipt.sourceStatuses, { ok: 3, unavailable: 1, skipped: 1 });
  fs.writeFileSync(path.join(scratch, 'fixture-source-census.json'), JSON.stringify({
    basis: 'Synthetic local sources; no claim about current production supply', receipt: result.receipt,
    packDigest: result.packDigest, verifyDigest: result.verifyDigest,
  }, null, 2) + '\n', { mode: 0o600 });
});

for (const n of [0, 2]) test(`${n} real qualified items hold with counted reasons and no writer`, async (t) => {
  const { result, writes } = await edition(t, { n });
  assert.equal(result.decision, 'hold');
  assert.equal(writes, 0);
  assert.equal(result.receipt.units, n);
  assert.equal(result.receipt.reasonCounts['below-minimum'], 1);
  assert.equal(result.receipt.noticeKey, 'weekly-roundup:2026-W40:hold');
  if (!n) assert.equal(result.receipt.sourceReasonCounts['no-records'], 1);
});

for (const [name, options] of [
  ['empty refetch', { fresh: '' }], ['weak single publisher', { tier: 'lead' }],
  ['expired event', { now: '2026-10-04T14:00:00Z' }],
]) test(`${name} never becomes an edition`, async (t) => {
  const { result, writes } = await edition(t, options);
  assert.equal(result.decision, 'hold');
  assert.equal(writes, 0);
  assert.equal(result.receipt.admitted, 0);
  assert.equal(Object.values(result.receipt.exclusionCounts).reduce((a, b) => a + b, 0), 3);
});

test('duplicated official records cannot pad two items to the minimum', async (t) => {
  const { result } = await edition(t, { n: 2, duplicate: true });
  assert.equal(result.decision, 'hold');
  assert.equal(result.receipt.units, 2);
  assert.equal(result.receipt.exclusionCounts.duplicate, 1);
});

test('previously covered occurrences cannot pad a new roundup edition', async (t) => {
  const first = await edition(t);
  const previous = { slug: 'prior-roundup', kind: 'roundup', roundupCoverage: { version: 1,
    isoWeek: '2026-W39', planningCutoff: '2026-09-25T15:00:00Z', keys: [first.pack.units[0].identityKey] } };
  const next = await edition(t, { posts: [previous] });
  assert.equal(next.result.decision, 'hold');
  assert.equal(next.result.units, 2);
  assert.equal(next.result.receipt.exclusionCounts['previously-covered'], 1);
});

test('existing weekly slug returns before any provider or writer; next ISO week gets a different identity', async (t) => {
  const root = fixture(t), posts = [{ slug: roundupSlug('2026-W40') }];
  fs.writeFileSync(path.join(root, 'data/posts.json'), JSON.stringify(posts));
  const { result, post } = await runRoundupV2({ root, run: root, out: path.join(root, 'out'), now: NOW }, {
    reason: () => { throw new Error('must not call'); }, verify: () => { throw new Error('must not call'); },
  });
  assert.equal(result.decision, 'already-published');
  assert.equal(result.published, false);
  assert.equal(result.receipt.noticeKey, null);
  assert.equal(post, null);
  assert.equal(isoWeekOf('2027-01-03T23:59:59Z').isoWeek, '2026-W53');
  assert.equal(isoWeekOf('2027-01-04T00:00:00Z').isoWeek, '2027-W01');
});

test('local fixture append → same-week replay writes exactly one canonical edition; next week has its own identity', async (t) => {
  const first = await edition(t, { dryRun: false });
  assert.equal(first.result.published, true);
  const postsFile = path.join(first.root, 'data/posts.json');
  const before = fs.readFileSync(postsFile, 'utf8');
  const again = await runRoundupV2({ root: first.root, run: first.root,
    out: path.join(first.root, 'again'), now: '2026-10-02T16:00:00Z' });
  assert.equal(again.result.decision, 'already-published');
  assert.equal(fs.readFileSync(postsFile, 'utf8'), before);
  assert.equal(JSON.parse(before).length, 1);
  const next = await runRoundupV2({ root: first.root, run: first.root,
    out: path.join(first.root, 'next'), now: '2026-10-05T00:00:00Z', dryRun: true }, { reasoned: { forms: [] } });
  assert.equal(next.result.slug, 'liberty-village-news-week-2026-w41');
  assert.equal(next.result.decision, 'hold');
  assert.equal(fs.readFileSync(postsFile, 'utf8'), before);
});

test('paid data defaults fail closed even with credentials: no ARK, Serper, Apify or submit refetch call', async (t) => {
  for (const policy of Object.values(ROUNDUP_PAID_PROVIDERS)) assert.deepEqual(policy, { enabled: false, maxRunUsd: 0, maxWeekUsd: 0 });
  assert.equal(roundupPaidProviderReason('unknown'), 'paid-provider-disabled');
  const root = fixture(t);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('unexpected external call'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const env = { APIFY_API_TOKEN: 'fixture-only', SERPER_API_KEY: 'fixture-only', BYTEPLUS_API_KEY: 'fixture-only' };
  const collected = await collectRoundup({ out: path.join(root, 'collect'), now: NOW, env,
    sources: [{ id: 'search', identityKind: 'news-discovery', url: 'https://google.serper.dev/news' }],
    watchList: [{ handle: 'libertyvillagebia', provider: 'apify', enabled: true }] });
  assert.equal(collected.census.instagram.reason, 'paid-provider-disabled');
  assert.equal(collected.census.serper.reason, 'paid-provider-disabled');
  const ark = { ok: true, provider: { id: 'byteplus-ark' } };
  await assert.rejects(reasonRoundupSignals([{ signalId: 'fixture' }], { env, resolved: ark }), /paid-provider-disabled/);
  await assert.rejects(writeRoundup({ units: [{}] }, { env, resolved: ark }), /paid-provider-disabled/);
  const file = path.join(root, 'pack.json');
  fs.writeFileSync(file, JSON.stringify({ signals: [{ sourceId: 'ig:libertyvillagebia', post: { shortcode: 'ABCD12345678' } }] }));
  await assert.rejects(runIgRefetch({ pack: file, out: path.join(root, 'refetch.json') }, { env }), /paid-provider-disabled/);
  assert.equal(fs.existsSync(path.join(root, 'refetch.json')), false);
  const { result } = await runRoundupV2({ root, run: root, out: path.join(root, 'held'), now: NOW, dryRun: true }, {
    signals: [{ signalId: 'fixture', sourceId: 'fixture-events' }],
    reason: (signals, options) => reasonRoundupSignals(signals, { ...options, env, resolved: ark }),
  });
  assert.equal(result.decision, 'hold');
  assert.equal(result.technicalFailure, false);
  assert.equal(result.receipt.reasonCounts['paid-provider-disabled'], 1);
  assert.equal(calls, 0);
});

test('source target binding and privileged env refusal happen before collection', () => {
  assert.doesNotThrow(() => assertRoundupSourceEnv({ ROUNDUP_SOURCE_TARGET: 'staging' }, 'staging'));
  for (const env of [{}, { ROUNDUP_SOURCE_TARGET: 'production' }])
    assert.throws(() => assertRoundupSourceEnv(env, 'staging'), /target_mismatch/);
  for (const key of ['CONTENT_DATABASE_URL', 'CONTENT_DATABASE_URL_UNPOOLED', 'CONTENT_DB_NAME', 'CONTENT_SITE_BYPASS',
    'CONTENT_DEPLOY_HOOK_URL', 'SLACK_WEBHOOK_URL', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_API_TOKEN'])
    assert.throws(() => assertRoundupSourceEnv({ [key]: 'fixture-private-value' }), /source_env_privileged/);
  assert.deepEqual(roundupReasonCounts([{ reason: 'private text' }, { reason: '__proto__' }, { reason: 'weak-source' }]), { other: 2, 'weak-source': 1 });
});

test('actual CLI emits a safe empty-supply hold receipt and persists the same outcome', (t) => {
  const root = fixture(t), out = path.join(root, 'out');
  const run = spawnSync(process.execPath, ['scripts/news-pilot/roundup-v2-run.mjs', '--run', root, '--root', root,
    '--out', out, '--now', NOW, '--dry-run'], { cwd: project, encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C' } });
  assert.equal(run.status, 0, run.stderr);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.decision, 'hold');
  assert.equal(receipt.units, 0);
  assert.deepEqual(receipt.reasonCounts, { 'below-minimum': 1, 'no-core': 1 });
  assert.deepEqual(receipt, JSON.parse(fs.readFileSync(path.join(out, 'result.json'))).receipt);
});
