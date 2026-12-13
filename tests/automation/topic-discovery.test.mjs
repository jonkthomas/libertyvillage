import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { siteRedirects } from '../../scripts/content/redirects.mjs';
import { buildSourcePack } from '../../scripts/automation/blog-source-pack.mjs';

import { isGeneratorKind } from '../../scripts/automation/candidate-state.mjs';
import {
  appendDiscoveredTopics as admitTopics, buildSerpApiPaaEntries, checkTopicGroundability,
  reserveGuideEligibility, intentFingerprint, discoverTopics,
} from '../../scripts/automation/topic-queue.mjs';
import { classifyFindings, preflightDecision } from '../../scripts/automation/preflight.mjs';
import { GATE_MODEL, KIND_POLICIES } from '../../scripts/automation/constants.mjs';

// Admission now requires fresh directory evidence even in the older
// normalization/dedup regressions; never silently bypass qualification.
const directory = JSON.parse(readFileSync(new URL('../../data/businesses.json', import.meta.url)));
const appendDiscoveredTopics = (queue, discoveries, options = {}) => admitTopics(queue, discoveries, { businesses: directory, ...options });

// Published posts from the live export that are absent from the committed export.
const brandPosts = [
  { slug: 'aroma-espresso-bar-liberty-village-review-guide', title: 'Aroma Espresso Bar Liberty Village: Full Review & What to Know' },
  { slug: 'jukebox-print-liberty-village-printing-guide-2026', title: 'Jukebox Print & Liberty Village Printing Guide (2026)' },
];

test('#260 queue admission keeps published parking coverage and refuses unsupported address packs', () => {
  const read = (name) => JSON.parse(readFileSync(new URL(`../../data/${name}.json`, import.meta.url), 'utf8'));
  const inventory = { businesses: read('businesses'), livePosts: read('posts'), services: read('services'), guides: read('topics') };
  const guide = inventory.guides.find((row) => row.slug === 'parking-guide');
  assert.ok(guide);
  for (const title of [guide.title, 'Parking Guide', 'Green P Parking Liberty Village']) {
    assert.equal(checkTopicGroundability({ title, kind: 'blog', ...inventory }).reason, 'duplicate intent', title);
  }
  const queued = read('topic-queue').topics.find((row) => row.title.startsWith('34 Hanna Ave Parking'));
  assert.ok(queued);
  const ground = checkTopicGroundability({ title: queued.title, kind: queued.kind, ...inventory });
  assert.equal(ground.ok, true);
  assert.equal(buildSourcePack({ topic: ground.editorialTitle, businesses: inventory.businesses }).reason, 'unsupported-operational-premise');
  const supported = [{ slug: 'hanna-parking', name: 'Hanna Parking', description: 'Parking at 34 Hanna Ave uses the rear entrance.' }, ...inventory.businesses];
  assert.equal(buildSourcePack({ topic: ground.editorialTitle, businesses: supported }).ok, true);
});

test('SerpApi PAA discovery requires the explicit Liberty Village phrase', () => {
  const entries = buildSerpApiPaaEntries([
    { question: 'Where should I eat in Liberty Village?' },
    { question: 'What is happening in Liberty Township?' },
    { question: 'What restaurants are in Liberty?' },
  ], 'Liberty Village restaurants');

  assert.deepEqual(entries.map((entry) => entry.title), ['Where Should I Eat In Liberty Village, Toronto?']);
  assert.deepEqual(entries.map((entry) => entry.source), ['serpapi']);
});

test('the PAA filter is case-insensitive but does not accept similar place names', () => {
  assert.deepEqual(buildSerpApiPaaEntries([
    { question: 'LIBERTY VILLAGE transit options' },
    { question: 'Is Liberty Village In Toronto?' },
  ], 'query').map((entry) => entry.title), [
    'LIBERTY VILLAGE Transit Options',
    'Is Liberty Village In Toronto?',
  ]);
  for (const question of [
    'Liberty Township restaurants',
    'Things to do near Liberty Center',
    'What restaurants are in Liberty?',
    '',
  ]) {
    assert.deepEqual(buildSerpApiPaaEntries([{ question }], 'query'), [], question);
  }
});

test('PAA contamination is filtered before the three-question cap', () => {
  const entries = buildSerpApiPaaEntries([
    { question: 'What is happening in Liberty Township?' },
    { question: 'Things to do near Liberty Center?' },
    { question: 'What restaurants are in Liberty?' },
    { question: 'Where is brunch in Liberty Village?' },
    { question: 'How do I reach Liberty Village by TTC?' },
    { question: 'What patios are open in Liberty Village?' },
    { question: 'A fourth valid Liberty Village question?' },
  ], 'query');
  assert.deepEqual(entries.map((entry) => entry.title), [
    'Where Is Brunch In Liberty Village, Toronto?',
    'How Do I Reach Liberty Village By TTC?',
    'What Patios Are Open In Liberty Village, Toronto?',
  ]);
});

test('GSC-derived topics are geo-qualified without changing their source evidence', async () => {
  const discovery = {
    kind: 'blog', title: 'Best patios near the stadium', source: 'gsc',
    rationale: 'GSC top query', addedAt: '2026-08-24T00:00:00.000Z',
  };
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, [discovery]);
  assert.equal(result.added.length, 1);
  assert.equal(result.added[0].title, 'Patio directory guide in Liberty Village, Toronto');
  assert.equal(result.added[0].source, discovery.source);
  assert.equal(result.added[0].rationale, discovery.rationale);
});

test('PR #115 discovery titles are geo-qualified and deduplicated by stable intent', async () => {
  const discoveries = [
    { kind: 'blog', title: 'Liberty Village Happy Hour', source: 'gsc', rationale: 'higher priority' },
    { kind: 'blog', title: 'Happy Hour Liberty Village', source: 'gsc', rationale: 'duplicate' },
    { kind: 'blog', title: 'Jukebox Printing', source: 'gsc', rationale: 'local business query' },
    { kind: 'blog', title: 'Is Liberty Village A Good Area?', source: 'serpapi', rationale: 'specific' },
    { kind: 'blog', title: 'Is Liberty Village Worth It?', source: 'serpapi', rationale: 'overlap' },
    { kind: 'blog', title: 'What Is Liberty Village Known For?', source: 'serpapi', rationale: 'valid PAA' },
  ];

  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries);

  assert.deepEqual(result.added.map((entry) => entry.title), [
    'Happy hour directory guide in Liberty Village, Toronto',
    'Is Liberty Village A Good Area?',
    'What Is Liberty Village Known For?',
  ]);
  assert.deepEqual(result.added.map((entry) => entry.rationale), [
    'higher priority', 'specific', 'valid PAA',
  ]);

  const replay = await appendDiscoveredTopics(result.queue, discoveries);
  assert.equal(replay.added.length, 0);
  assert.deepEqual(replay.queue, result.queue);

  const priorRun = await appendDiscoveredTopics({ version: 1, topics: [] }, [{
    kind: 'blog', title: 'Happy Hour Liberty Village', source: 'gsc', rationale: 'prior run',
  }]);
  const crossRun = await appendDiscoveredTopics(priorRun.queue, [{
    kind: 'blog', title: 'Liberty Village Happy Hour', source: 'gsc', rationale: 'later run',
  }]);
  assert.equal(crossRun.added.length, 0, 'word-order intent duplicates stay rejected across runs');
  assert.deepEqual(crossRun.queue, priorRun.queue);
});

// Keep the positive dedupe cases grounded without relying on a match for “what”.
const winterActivities = [1, 2].map(n => ({
  slug: `winter-activities-${n}`, name: `Winter activities ${n}`, category: 'recreation',
  description: 'There are fun things for kids to do here in winter, including indoor skating.',
  address: `${n} Synthetic Street, Toronto`,
}));

// 2026-10-26 production topic-discovery: the gate rejected the whole submission
// because these two PAA paraphrases were appended as separate topics.
test('near-paraphrase PAA questions collapse to one topic before submission', async () => {
  const discoveries = buildSerpApiPaaEntries([
    { question: 'Is Liberty Village a nice area?' },
    { question: 'Is Liberty Village a good place to live?' },
  ], 'Liberty Village Toronto');
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries);
  assert.deepEqual(result.added.map((entry) => entry.title), ['Is Liberty Village A Nice Area?']);

  const exact = await appendDiscoveredTopics({ version: 1, topics: [] }, [
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Nice Area?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Good Place To Live?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'What Is Liberty Village, Toronto Known For?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'What Is Liberty Village, Toronto Famous For?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'What Is There To Do In Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'What Are Some Fun Things To Do In Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
  ], { businesses: [...directory, ...winterActivities] });
  assert.deepEqual(exact.added.map((entry) => entry.title), [
    'Is Liberty Village A Nice Area?',
    'What Is Liberty Village Known For?',
    'What Is There To Do In Liberty Village, Toronto?',
  ]);

  const queued = await appendDiscoveredTopics({ version: 1, topics: [] }, [
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Good Area?', source: 'serpapi', rationale: 'prior week' },
  ]);
  const nextWeek = await appendDiscoveredTopics(queued.queue, [
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Good Place To Live?', source: 'serpapi', rationale: 'PAA' },
  ]);
  assert.equal(nextWeek.added.length, 0, 'a paraphrase of an already queued topic stays out');
});

test('published paraphrases are not queued; distinct intents also need directory evidence', async () => {
  const publishedPosts = [{ title: 'Is Liberty Village, Toronto a Good Area to Live In?', slug: 'is-liberty-village-toronto-a-good-area' }];
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, [
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Nice Area?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto Safe?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'How Much Does It Cost To Live In Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'How Expensive Is Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto Walkable?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto Good For Families?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'What Is The Best Place To Eat In Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'What To Do In Liberty Village, Toronto In Winter?', source: 'serpapi', rationale: 'PAA' },
  ], { publishedPosts, businesses: [...directory, ...winterActivities] });
  assert.deepEqual(result.added.map((entry) => entry.title), [
    'Is Liberty Village Good For Families?',
    'What Is The Best Place To Eat In Liberty Village, Toronto?',
    'What To Do In Liberty Village In Winter?',
  ]);
  assert.equal(result.rejected['insufficient-directory-evidence'], 4, 'directory facts do not establish safety, neighbourhood cost or walkability');
});

test('every place-to-live wording collapses to one livability topic; other intents stay distinct', async () => {
  const discoveries = buildSerpApiPaaEntries([
    { question: 'Is Liberty Village the best place to live?' },
    { question: 'Is Liberty Village a place to live?' },
    { question: 'Is Liberty Village an ideal neighbourhood?' },
  ], 'Liberty Village Toronto');
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries);
  assert.deepEqual(result.added.map((entry) => entry.title), ['Is Liberty Village The Best Place To Live?']);

  const queued = await appendDiscoveredTopics({ version: 1, topics: [] }, [
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Good Area?', source: 'serpapi', rationale: 'prior week' },
  ]);
  const controls = await appendDiscoveredTopics(queued.queue, [
    { kind: 'blog', title: 'Living In Liberty Village, Toronto', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto Safe To Live?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto A Good Place For Kids?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'How Much Is Rent In Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Where Should I Live In Liberty Village, Toronto?', source: 'serpapi', rationale: 'PAA' },
    { kind: 'blog', title: 'Is Liberty Village, Toronto Worth Visiting?', source: 'serpapi', rationale: 'PAA' },
  ], { businesses: [...directory, ...winterActivities] });
  assert.deepEqual(controls.added.map((entry) => entry.title), [
    'Is Liberty Village Safe To Live?',
    'Is Liberty Village A Good Place For Kids?',
    'How Much Is Rent In Liberty Village, Toronto?',
    'Where Should I Live In Liberty Village, Toronto?',
    'Is Liberty Village Worth Visiting?',
  ]);
});

test('best-places recommendations are not folded into residential livability', async () => {
  const queue = { version: 1, topics: [
    { key: 'g', kind: 'blog', title: 'Is Liberty Village, Toronto A Good Area?', source: 'serpapi', rationale: 'prior week' },
  ] };
  const publishedPosts = [{ title: 'Is Liberty Village, Toronto a Good Area to Live In?', slug: 'is-liberty-village-toronto-a-good-area' }];
  const discoveries = buildSerpApiPaaEntries([
    { question: 'What are the best places in Liberty Village?' },
    { question: 'What is the best area in Liberty Village?' },
    { question: 'Is Liberty Village the best place to live?' },
  ], 'Liberty Village Toronto');
  const result = await appendDiscoveredTopics(queue, discoveries, { publishedPosts });
  assert.deepEqual(result.added.map((entry) => entry.title), [
    'What Are The Best Places In Liberty Village, Toronto?',
    'What Is The Best Area In Liberty Village, Toronto?',
  ]);
});

test('historical raw GSC queue titles block their editorial directory-guide form', async () => {
  // Stored exactly as the 2026-08/09 runs appended them, before editorial titles.
  const queue = { version: 1, topics: [
    { key: 'h', kind: 'blog', title: 'Liberty Village Happy Hour', source: 'gsc', rationale: 'Aug run' },
    { key: 'g', kind: 'blog', title: 'Liberty Village Gyms', source: 'gsc', rationale: 'Sep run' },
  ] };
  const result = await appendDiscoveredTopics(queue, [
    { kind: 'blog', title: 'Liberty Village Happy Hour', source: 'gsc', rationale: 'GSC top query' },
    { kind: 'blog', title: 'liberty village gyms', source: 'gsc', rationale: 'GSC top query' },
    { kind: 'blog', title: 'brunch liberty village', source: 'gsc', rationale: 'GSC top query' },
  ]);
  assert.deepEqual(result.added.map((entry) => entry.title), ['Brunch directory guide in Liberty Village, Toronto']);
});

test('a failing PostHog source is reported, never silent', async (t) => {
  const names = ['GOOGLE_APPLICATION_CREDENTIALS', 'SERPAPI_API_KEY', 'POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const realFetch = globalThis.fetch;
  t.after(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    globalThis.fetch = realFetch;
  });
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  delete process.env.SERPAPI_API_KEY;
  process.env.POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE = 'test-token';
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const warn = t.mock.method(console, 'warn', () => {});
  const found = await discoverTopics({ now: new Date('2026-10-26T10:00:00Z'), businesses: [] });
  assert.deepEqual(found, []);
  assert.equal(warn.mock.callCount(), 2);
  assert.ok(warn.mock.calls.some((call) => /^topic discovery: PostHog source failed: /.test(String(call.arguments[0]))));
});

test('unsupported GSC themes stay out while PostHog titles retain their source', async () => {
  const discoveries = [
    { kind: 'blog', title: 'Liberty Village Farmers Market', source: 'gsc', rationale: 'GSC top query' },
    { kind: 'seo', title: 'Beard services at barbers', source: 'implicit-discovery', rationale: 'PostHog landing\nGrowth hints: ' + JSON.stringify({ url: 'https://libertyvillage.co/guide/beard-services-at-barbers' }) },
  ];

  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries, {
    businesses: [1, 2].map(n => ({ slug: `synthetic-barber-${n}`, name: `Synthetic barber ${n}`, category: 'barbers', description: 'Synthetic beard services.', address: `${n} Synthetic Street, Toronto` })),
    guides: [{ slug: 'beard-services-at-barbers', title: 'Beard services at barbers in Liberty Village' }],
  });

  assert.deepEqual(result.added.map((entry) => entry.title), [
    'Beard services at barbers in Liberty Village, Toronto',
  ]);
  assert.deepEqual(result.added.map((entry) => entry.source), ['implicit-discovery']);
  assert.match(result.added[0].rationale, /^PostHog landing\nGrowth hints: /);
});

test('topic-discovery is coordinator-gated but never a candidate-ladder kind', () => {
  assert.equal(isGeneratorKind('topic-discovery'), false);
  assert.equal(isGeneratorKind('blog'), true);
});

test('topic-discovery no-fixer policy reaches the runtime finding classifier', () => {
  const sha = 'a'.repeat(40);
  const passing = { overall: 8.5, findings: [], model: GATE_MODEL, commit_sha: sha };
  const rejected = { ...passing, overall: 7.5 };
  assert.equal(KIND_POLICIES['topic-discovery'].noFixer, true);
  assert.deepEqual(classifyFindings('topic-discovery', passing, {
    changedFiles: ['data/topic-queue.json'],
  }), { repairable: [], unrepairable: [], noFixer: true, allUnrepairable: false });
  assert.equal(preflightDecision({
    kind: 'topic-discovery', contentSha: sha, attempts: 0,
    changedFiles: ['data/topic-queue.json'], verdict: passing,
  }), 'go', 'a passing verdict is still a pass, not an unrepairable verdict');
  assert.equal(preflightDecision({
    kind: 'topic-discovery', contentSha: sha, attempts: 0,
    changedFiles: ['data/topic-queue.json'],
    verdict: rejected,
  }), 'unrepairable');
});

test('groundability rejects malformed geography, outside places, navigation and duplicate intent', () => {
  const businesses = [{ id: 'cafe', name: 'Good Cafe', live: true, description: 'Local cafe.' }];
  const check = (title, more = {}) => checkTopicGroundability({ title, kind: 'blog', businesses, ...more });
  for (const title of [
    'Best cafes Liberty Village Toronto Liberty Village Toronto',
    'Liberty Village Liberty Village brunch',
    'Liberty Village Toronto Liberty Village',
    'Best coffee Liberty Village Toronto cafes',
    'Best coffee Toronto Toronto',
  ]) assert.match(check(title).reason, /malformed/);
  assert.match(check('Best brunch in Parkdale').reason, /outside/);
  assert.match(check('Good Cafe hours').reason, /navigation/);
  assert.match(check('Liberty Village cafes', { livePosts: [{ title: 'Cafes in Liberty Village' }] }).reason, /duplicate/);
  assert.match(check('Liberty Village cafes', { consumedFingerprints: [intentFingerprint('Liberty Village cafes')] }).reason, /duplicate/);
});

test('one embedded qualified locality has the same editorial admission at intake and for durable rows', async () => {
  const title = 'Is Liberty Village, Toronto Downtown?';
  const durable = { key: 'existing-key', kind: 'blog', title, source: 'serpapi', rationale: 'retained' };
  const queue = { version: 1, topics: [durable] };
  const original = structuredClone(queue);
  const ground = checkTopicGroundability({ title, kind: 'blog' });
  assert.equal(ground.ok, true);
  assert.equal(ground.editorialTitle, 'Is Liberty Village Downtown?');
  assert.equal(ground.fingerprint, checkTopicGroundability({ title: ground.editorialTitle, kind: 'blog' }).fingerprint);
  const intake = await appendDiscoveredTopics({ version: 1, topics: [] }, [durable]);
  assert.equal(intake.added[0].title, ground.editorialTitle);
  assert.deepEqual(checkTopicGroundability({ title: intake.added[0].title, kind: 'blog' }), ground);
  assert.equal((await appendDiscoveredTopics(queue, [durable])).added.length, 0);
  assert.deepEqual(queue, original, 'stored title and key stay untouched');
  assert.equal(checkTopicGroundability({ title, kind: 'blog', consumedFingerprints: [intentFingerprint(title)] }).reason, 'duplicate intent');
  for (const bad of ['Liberty Village', 'Liberty Village, Toronto', 'Liberty Village Toronto',
    'Is Liberty Village, Toronto Liberty Village Downtown?', 'Is Liberty Village, Toronto Toronto Downtown?',
    'Is Liberty Village Toronto Downtown?']) {
    assert.equal(checkTopicGroundability({ title: bad, kind: 'blog' }).reason, 'malformed geo suffix', bad);
  }
  assert.equal(checkTopicGroundability({ title: 'Is Liberty Village, Toronto Near Parkdale?', kind: 'blog' }).reason, 'outside Liberty Village');
  const pair = await appendDiscoveredTopics({ version: 1, topics: [] }, [title, 'Is Liberty Village, Toronto Considered Downtown?']
    .map(value => ({ kind: 'blog', title: value, source: 'serpapi' })));
  assert.equal(pair.added.length, 1, 'existing near-duplicate screen collapses downtown variants');
  assert.equal(checkTopicGroundability({ title: 'Is Liberty Village, Toronto Pet Friendly?', kind: 'blog' }).reason, 'unsupported operational premise');
});

test('one expected GSC suffix yields a canonical editorial intent without weakening premise checks', () => {
  const records = [
    { id: 'one', live: true, name: 'One', description: 'Happy hour 4-6 and coffee.' },
    { id: 'two', live: true, name: 'Two', description: 'Happy hour 5-7 and coffee.' },
  ];
  const check = (title, more = {}) => checkTopicGroundability({ title, kind: 'blog', businesses: records, ...more });
  const coffee = check('best coffee Liberty Village Toronto');
  assert.equal(coffee.ok, true);
  assert.equal(coffee.editorialTitle, 'best coffee');
  assert.equal(check('best coffee in Liberty Village Toronto?').editorialTitle, 'best coffee?');
  assert.equal(check('best coffee Liberty Village, Toronto').editorialTitle, 'best coffee');
  assert.equal(coffee.fingerprint, check('Best coffee in Liberty Village').fingerprint);
  assert.match(check('best coffee Liberty Village Toronto', { livePosts: [{ title: 'Best coffee in Liberty Village' }] }).reason, /duplicate/);
  assert.deepEqual(check('happy hour Liberty Village Toronto').supportingRecordIds, ['one', 'two']);
  assert.equal(check('pet friendly patios Liberty Village Toronto').ok, false);
  assert.match(check('pet friendly patios Liberty Village Toronto').reason, /unsupported operational premise/);
  assert.match(check('best coffee Liberty Village Toronto Liberty Village Toronto').reason, /malformed/);
});

test('published guides, best hubs and redirect paths block existing intents', async () => {
  const title = 'What Is There To Do In Liberty Village, Toronto?';
  const guide = { slug: 'things-to-do', title: 'Things to Do in Liberty Village Toronto (2026)' };
  const check = (more) => checkTopicGroundability({ title, kind: 'blog', redirects: [], ...more });
  assert.equal(check({ guides: [guide] }).reason, 'duplicate intent');
  for (const state of [{ live: false }, { unpublished: true }, { draft: true }, { liveRev: 0 }]) {
    assert.equal(check({ guides: [{ ...guide, ...state }] }).ok, true);
  }
  assert.equal(check({ guides: [guide], title: 'Things to Do With Kids in Liberty Village' }).ok, true);
  assert.equal(check({ services: [{ slug: 'dentists', pluralName: 'Dentists' }], title: 'Best Dentists in Liberty Village' }).reason, 'duplicate intent');
  const redirects = [{ source: '/blog/old-cycling-routes', destination: '/guide/bike-trails', statusCode: 301 }];
  for (const redirectedTitle of ['Old cycling routes in Liberty Village', 'Bike trails in Liberty Village']) {
    assert.equal(check({ title: redirectedTitle, redirects }).reason, 'duplicate intent');
  }
  assert.equal(check({ title: 'Parks Green Spaces in Liberty Village', redirects: await siteRedirects() }).reason, 'duplicate intent', 'use the shared declared redirect inventory');
  const logs = [];
  const discovery = await appendDiscoveredTopics({ version: 1, topics: [] }, [
    { kind: 'blog', title, source: 'serpapi', rationale: 'PAA' },
  ], { guides: [guide], redirects: [], log: (reason) => logs.push(reason) });
  assert.equal(discovery.added.length, 0);
  assert.match(logs[0], /intent already served.*\/guide\/things-to-do/);
});

test('#261 history and naming aliases use the published guide and discovery keeps its URL', async () => {
  const guide = { slug: 'history-of-liberty-village', title: 'History of Liberty Village' };
  const titles = [
    'Why Is It Called Liberty Village Toronto?',
    'Why is it called Liberty Village?',
    'History of Liberty Village',
    'Origin of the name Liberty Village',
    'What is the origin of the name Liberty Village?',
    'What is Liberty Village named after?',
  ];
  for (const title of titles) {
    // Either the slug or the title alone supplies the published history intent.
    for (const record of [{ slug: guide.slug }, { slug: 'local-history', title: guide.title }]) {
      assert.equal(checkTopicGroundability({ title, kind: 'blog', guides: [record] }).reason, 'duplicate intent', title);
    }
    assert.equal(checkTopicGroundability({ title, kind: 'blog' }).reason, 'groundable', title);
  }
  for (const state of [{ live: false }, { unpublished: true }, { draft: true }, { liveRev: 0 }]) {
    assert.equal(checkTopicGroundability({ title: titles[0], kind: 'blog', guides: [{ ...guide, ...state }] }).ok, true);
  }
  const logs = [];
  const result = await appendDiscoveredTopics({ version: 1, topics: [] },
    titles.map(title => ({ title, kind: 'blog', source: 'serpapi', rationale: 'PAA' })),
    { guides: [guide], log: reason => { logs[logs.length] = reason; } });
  assert.equal(result.added.length, 0);
  assert.equal(logs.length, titles.length);
  for (const log of logs) assert.match(log, /intent already served; keeping \/guide\/history-of-liberty-village$/);
});

test('#261 history alias retains current events, other subjects and distinct local intents', async () => {
  const titles = [
    // Current tour events need dates and availability beyond evergreen history.
    'Liberty Village history walking tour events this weekend',
    'History of Liberty Village walking tour events this weekend',
    'Toronto Carpet Factory lofts for rent',
    'Liberty Village BIA news',
    'History of the Toronto Carpet Factory in Liberty Village',
    'Origin of the name Toronto Carpet Factory in Liberty Village',
    'What is the Toronto Carpet Factory in Liberty Village named after?',
  ];
  const guides = [{ slug: 'history-of-liberty-village' }];
  for (const title of titles) {
    assert.equal(checkTopicGroundability({ title, kind: 'blog', guides }).reason, /\bevents\b/.test(title) ? 'unsupported event premise' : 'groundable', title);
  }
  assert.equal(checkTopicGroundability({
    title: 'Why Is It Called Liberty Village Toronto?', kind: 'blog',
    businesses: [{ slug: 'history-of-liberty-village', name: 'History of Liberty Village', live: true }],
  }).reason, 'groundable', 'a listing does not supply editorial history coverage');
  // The two walking-tour phrasings share a queue intent; submit the three distinct controls.
  const discoveries = [titles[0], titles[2], titles[3]];
  const result = await appendDiscoveredTopics({ version: 1, topics: [] },
    discoveries.map(title => ({ title, kind: 'blog', source: 'serpapi', rationale: 'PAA' })), { guides });
  assert.equal(result.added.length, 2, 'event occurrence is no longer admitted from directory facts');
});

test('#256 visitor stay aliases use the published guide and discovery keeps its URL', async () => {
  const guide = { slug: 'where-to-stay', title: 'Where to Stay in Liberty Village' };
  const titles = [
    'Is Liberty Village A Good Place To Stay In Toronto?',
    'Liberty Village place to stay', 'Good places to stay in Liberty Village',
    'Where to stay in Liberty Village', 'Stay in Liberty Village',
    'Liberty Village where-to-stay guide',
  ];
  for (const title of titles) {
    // Either the slug or the title alone supplies the existing guide intent.
    for (const record of [{ slug: guide.slug }, { slug: 'visitor-guide', title: guide.title }]) {
      assert.equal(checkTopicGroundability({ title, kind: 'blog', guides: [record] }).reason, 'duplicate intent', title);
    }
    assert.equal(checkTopicGroundability({ title, kind: 'blog' }).reason, 'groundable', title);
  }
  for (const state of [{ live: false }, { unpublished: true }, { draft: true }, { liveRev: 0 }]) {
    assert.equal(checkTopicGroundability({ title: titles[0], kind: 'blog', guides: [{ ...guide, ...state }] }).ok, true);
  }
  const logs = [];
  const result = await appendDiscoveredTopics({ version: 1, topics: [] },
    titles.map(title => ({ title, kind: 'blog', source: 'serpapi', rationale: 'PAA' })),
    { guides: [guide], log: reason => logs.push(reason) });
  assert.equal(result.added.length, 0);
  assert.equal(logs.length, titles.length);
  for (const log of logs) assert.match(log, /intent already served; keeping \/guide\/where-to-stay$/);
});

test('#256 stay alias retains qualified visitor intents and separates resident livability', async () => {
  const titles = [
    'Where to stay in Liberty Village with kids',
    'Good places to stay near BMO Field in Liberty Village',
    'Stay in Liberty Village for a work trip',
    'Is Liberty Village a good place to live?',
    'Stay active in Liberty Village',
    'Liberty Village Running Routes for Beginners', 'Liberty Village Running Routes at Sunrise',
    '34 Hanna Ave Parking', 'Liberty Village hotels',
    'Goodlife Liberty Village Review', 'Green P Parking Liberty Village Review',
    'Jukebox Printing Liberty Village Review',
  ];
  const guides = [{ slug: 'where-to-stay' }];
  for (const title of titles) {
    assert.equal(checkTopicGroundability({ title, kind: 'blog', guides }).reason, 'groundable', title);
  }
  assert.equal(checkTopicGroundability({
    title: 'Is Liberty Village A Good Place To Stay In Toronto?', kind: 'blog',
    livePosts: [{ slug: 'is-liberty-village-toronto-a-good-area', title: 'Is Liberty Village a good place to live?' }],
  }).reason, 'groundable');
  const result = await appendDiscoveredTopics({ version: 1, topics: [] },
    titles.map(title => ({ title, kind: 'blog', source: 'serpapi', rationale: 'PAA' })), { guides });
  assert.equal(result.added.length, titles.length - 2);
  assert.equal(result.rejected['unsupported-operational-premise'], 2, 'address and facility parking require matching facts');
});

test('#254 generic dining aliases duplicate the restaurant hub or either existing restaurant post', () => {
  const inventories = [
    { services: [{ slug: 'restaurants', name: 'Restaurant', pluralName: 'Restaurants' }] },
    { livePosts: [{ slug: 'best-restaurants-liberty-village-locals-guide', title: 'Where Locals Actually Eat in Liberty Village (2026 Insider Guide)' }] },
    { livePosts: [{ slug: 'best-restaurants-liberty-village-2026-definitive-guide', title: "The Best Restaurants in Liberty Village (2026): A Local's Definitive Guide to Where to Eat" }] },
  ];
  for (const inventory of inventories) {
    for (const title of [
      'What Is The Best Place To Eat In Liberty Village, Toronto?',
      'Best places to eat in Liberty Village', 'Where to eat in Liberty Village',
      'Best food in Liberty Village', 'Dining in Liberty Village',
    ]) assert.equal(checkTopicGroundability({ title, kind: 'blog', ...inventory }).reason, 'duplicate intent', title);
    const businesses = ['one', 'two'].map((id) => ({ id, name: id, live: true, description: 'Brunch and late-night dining.' }));
    for (const title of [
      'Best Thai restaurants in Liberty Village', 'Best Italian restaurants in Liberty Village',
      'Best Indian restaurants in Liberty Village', 'Best places to eat near BMO Field in Liberty Village',
      'World Cup dining in Liberty Village', 'Brunch restaurants in Liberty Village',
      'Late-night places to eat in Liberty Village',
    ]) assert.equal(checkTopicGroundability({ title, kind: 'blog', businesses, ...inventory }).ok, true, title);
  }
  assert.equal(checkTopicGroundability({ title: 'Where to eat in Liberty Village', kind: 'blog' }).ok, true);
});

test('#254 queue with published coverage rejects five covered intents and preserves #251 rejections', async () => {
  const read = (name) => JSON.parse(readFileSync(new URL(`../../data/${name}.json`, import.meta.url), 'utf8'));
  const shared = {
    kind: 'blog', businesses: read('businesses'), livePosts: [...read('posts'), ...brandPosts],
    services: read('services'), guides: read('topics'), redirects: await siteRedirects(),
  };
  const duplicates = [
    'What Is The Best Place To Eat In Liberty Village, Toronto?', 'Goodlife Liberty Village',
    'Green P Parking Liberty Village', 'Jukebox Printing Liberty Village Toronto', 'Aroma Espresso Bar Liberty Village',
    'Liberty Village Happy Hour', 'Liberty Village Farmers Market',
    'What Are Some Fun Things To Do In Liberty Village, Toronto?',
    'What Is There To Do In Liberty Village, Toronto?', 'What To Do In Liberty Village, Toronto?',
    'Liberty Village Gyms', 'Liberty Village Spa',
  ];
  const queue = read('topic-queue').topics;
  for (const title of duplicates) {
    const entry = queue.find((entry) => entry.title === title);
    assert.ok(entry, `real queue entry: ${title}`);
    assert.equal(checkTopicGroundability({ ...shared, title: entry.title }).reason, 'duplicate intent', title);
    assert.equal(checkTopicGroundability({ ...shared, businesses: [], title: entry.title }).reason, 'duplicate intent', `covered without listings: ${title}`);
  }
  for (const title of [
    'Best places to eat near BMO Field in Liberty Village',
    'World Cup dining in Liberty Village', '34 Hanna Ave Parking Liberty Village Toronto',
  ]) assert.equal(checkTopicGroundability({ ...shared, title }).ok, true, title);
  // Supply premise evidence so these controls exercise dedup rather than fail an
  // unrelated operational-claim gate. That gate must still reject without facts.
  const businesses = ['one', 'two'].map((id) => ({ id, name: id, live: true, description: 'Brunch and late-night dining.' }));
  for (const title of ['Brunch restaurants in Liberty Village', 'Late-night places to eat in Liberty Village']) {
    assert.equal(checkTopicGroundability({ ...shared, businesses, title }).ok, true, title);
    assert.equal(checkTopicGroundability({ ...shared, businesses: [], title }).reason, 'unsupported operational premise');
  }
});

test('#254 brand dedup requires a published post and retains qualified intents', () => {
  const goodlife = { slug: 'goodlife-fitness-liberty-village-review-guide', title: 'GoodLife Fitness Liberty Village: Honest Review, Prices & Hours 2026' };
  assert.equal(checkTopicGroundability({ title: 'Goodlife Liberty Village', kind: 'blog', livePosts: [goodlife] }).reason, 'duplicate intent');
  for (const [title, post] of [
    ['Goodlife Liberty Village', goodlife],
    ['Jukebox Printing Liberty Village Toronto', brandPosts[1]],
    ['Aroma Espresso Bar Liberty Village', brandPosts[0]],
  ]) {
    const check = (record) => checkTopicGroundability({ title, kind: 'blog', livePosts: [record] });
    assert.equal(check(post).reason, 'duplicate intent', title);
    for (const state of [{ live: false }, { unpublished: true }, { draft: true }, { liveRev: 0 }]) {
      assert.equal(check({ ...post, ...state }).ok, true, `${title}: ${JSON.stringify(state)}`);
    }
  }
  assert.equal(checkTopicGroundability({ title: 'Goodlife personal training in Liberty Village', kind: 'blog', livePosts: [goodlife] }).ok, true);
  assert.equal(checkTopicGroundability({ title: 'Aroma Espresso Bar Liberty Village', kind: 'blog', businesses: [{ slug: 'aroma-fine-indian-cuisine', name: 'Aroma Fine Indian Cuisine' }] }).ok, true);
});

test('#254 listed businesses without a published post remain groundable for a review', () => {
  for (const business of [
    { slug: 'school-restaurant', name: 'School Restaurant' },
    { slug: 'goodlife-fitness-liberty-village', name: 'GoodLife Fitness Liberty Village' },
    { slug: 'jukebox-print', name: 'Jukebox Print' },
    { slug: 'aroma-espresso-bar', name: 'Aroma Espresso Bar' },
  ]) {
    for (const title of [`${business.name} Review`, `${business.name.replace(/\s+Liberty Village$/i, '')} Liberty Village`]) {
      assert.equal(checkTopicGroundability({ title, kind: 'blog', businesses: [business] }).reason, 'groundable', title);
    }
  }
});

test('operational claims require two supporting live records and reserve guide needs six facts', () => {
  const records = [
    { id: 'one', live: true, name: 'One', address: '1 Liberty St', hours: 'Happy hour 4-6', description: 'Patio and brunch.' },
    { id: 'two', live: true, name: 'Two', address: '2 Liberty St', description: 'Happy hour 5-7. Patio dining.' },
    { id: 'three', live: true, name: 'Three', website: 'https://example.com', phone: '416-555-0100' },
  ];
  const check = (title, businesses = records) => checkTopicGroundability({ title, kind: 'blog', businesses });
  assert.equal(check('Pet-friendly Liberty Village cafes').ok, false);
  assert.deepEqual(check('Happy hour in Liberty Village').supportingRecordIds, ['one', 'two']);
  assert.equal(check('Happy hour in Liberty Village', records.slice(0, 1)).ok, false);
  const reserve = reserveGuideEligibility({ businesses: records });
  assert.equal(reserve.ok, true);
  assert.equal(reserve.recordIds.length, 3);
  assert.ok(reserve.facts.length >= 6);
  assert.equal(reserveGuideEligibility({ businesses: records.slice(0, 2) }).ok, false);
  assert.equal(reserveGuideEligibility({ businesses: [{ ...records[0], live: false }, ...records.slice(1)] }).ok, false);
  assert.equal(reserve.facts.some((fact) => fact.field === 'price'), false);
});
