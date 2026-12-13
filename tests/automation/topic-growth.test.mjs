import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { candidatesFromGsc, rankTopicCandidates, localEvidenceHints, growthHints, appendDiscoveredTopics as admitTopics, discoverTopics, gscEditorialTitle, gscServedPage, checkTopicGroundability, topicKey, validTopicRetirement, withTopicSupplyMetadata } from '../../scripts/automation/topic-queue.mjs';
import { buildSourcePack, verifySourcePack, DIRECTORY_FACETS } from '../../scripts/automation/blog-source-pack.mjs';
import { validateRecord } from '../../scripts/content/validate.mjs';
import { testDb } from '../content/helpers/db.mjs';
const directory = JSON.parse(fs.readFileSync(new URL('../../data/businesses.json', import.meta.url)));
const appendDiscoveredTopics = (queue, discoveries, options = {}) => admitTopics(queue, discoveries, { businesses: directory, ...options });
const current = [
  { keys: ['https://libertyvillage.co/directory', 'liberty village coffee'], clicks: 10, impressions: 1000, position: 22 },
  { keys: ['https://libertyvillage.co/blog/gyms', 'liberty village gyms'], clicks: 70, impressions: 900, position: 2 },
];

const dentistCandidate = {
  kind: 'blog', title: 'Dentists in Liberty Village: Your Neighbourhood Dental Care Guide',
  source: 'serpapi', rationale: 'local intent',
};

test('GSC local questions map through canonical locality and keep served queries out', async () => {
  assert.equal(gscEditorialTitle('is liberty village, toronto worth visiting'), 'Is Liberty Village Worth Visiting?');
  for (const query of ['where is liberty township', 'liberty village', 'near liberty village', 'what about liberty village']) assert.equal(gscEditorialTitle(query), null, query);
  const rows = ['is liberty village worth visiting', 'what is liberty village famous for'].map(query => ({ query, impressions: 10 }));
  const candidates = candidatesFromGsc(rows);
  assert.equal(candidates.length, 2);
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, candidates, {
    publishedPosts: [{ slug: 'what-is-liberty-village-known-for', title: 'What Is Liberty Village Known For?' }], log: () => {},
  });
  assert.deepEqual(result.added.map(e => e.title), ['Is Liberty Village Worth Visiting?']);
});

test('GSC 28-day candidates retain weekly deltas rather than comparing 28 days with 7', () => {
  const query = 'is liberty village worth visiting';
  const dormant = 'where is liberty village located';
  const result = candidatesFromGsc([{ query, impressions: 30 }], [{ query, impressions: 10 }, { query: dormant, impressions: 5 }], {
    candidateRows: [{ query, impressions: 120 }, { query: dormant, impressions: 20 }],
  });
  assert.deepEqual(result.map(e => [e.growth.impressions, e.growth.impressionGrowth]), [[120, 2], [20, -1]]);
});

test('all eight existing GSC theme mappings remain unchanged', () => {
  for (const [query, label] of [['happy hour', 'Happy hour'], ['patios', 'Patio'], ['brunch', 'Brunch'], ['coffee', 'Coffee shop'],
    ['gyms', 'Gym'], ['restaurants', 'Restaurant'], ['bakery', 'Bakery'], ['hair salons', 'Hair salon']]) {
    assert.equal(gscEditorialTitle(`${query} liberty village`), `${label} directory guide in Liberty Village, Toronto`);
  }
  assert.equal(gscEditorialTitle('Jukebox Printing Liberty Village'), null);
});

test('GSC dentist, parking and breakfast fragments produce natural questions at intake and admission', () => {
  for (const [query, title] of [
    ['dentist near liberty village', 'Where Near Liberty Village Can I Find A Dentist?'],
    ['parking near liberty village', 'Where Near Liberty Village Can I Find Parking?'],
    ['best breakfast liberty village', 'Where In Liberty Village Can I Get The Best Breakfast?'],
  ]) {
    assert.equal(gscEditorialTitle(query), title);
    assert.equal(checkTopicGroundability({ title, kind: 'blog' }).editorialTitle, title);
  }
  assert.equal(gscEditorialTitle('liberty village cost mysterious fragment'), null);
  assert.equal(gscEditorialTitle('altea liberty village membership cost'), 'What Does An Altea Liberty Village Membership Cost?');
});

test('GSC lookup aliases reuse live category, guide and post coverage before queue append', async () => {
  const cases = [
    ['dentist near liberty village', { services: [{ slug: 'dentists', name: 'Dentist' }] }, '/best/dentists'],
    ['hotels near liberty village', { guides: [{ slug: 'where-to-stay', title: 'Liberty Village Hotels & Where to Stay in Toronto' }] }, '/guide/where-to-stay'],
    ['bars near liberty village', { services: [{ slug: 'bars', pluralName: 'Bars' }] }, '/best/bars'],
    ['food near liberty village', { services: [{ slug: 'restaurants', name: 'Restaurant' }] }, '/best/restaurants'],
    ['best breakfast liberty village', { services: [{ slug: 'brunch-spots', name: 'Brunch Spot' }] }, '/best/brunch-spots'],
    ['best breakfast liberty village', { guides: [{ slug: 'brunch-guide', title: 'Brunch Guide' }] }, '/guide/brunch-guide'],
    ['is liberty village safe', { guides: [{ slug: 'safety-guide', title: 'Safety Guide' }] }, '/guide/safety-guide'],
    ['dentist near liberty village', { publishedPosts: [{ slug: 'dentists-liberty-village-2026', title: 'Dentists in Liberty Village (2026)' }] }, '/blog/dentists-liberty-village-2026'],
    ['food near liberty village', { publishedPosts: [{ slug: 'best-restaurants-liberty-village-locals-guide', title: 'Best Restaurants in Liberty Village: Locals Guide' }] }, '/blog/best-restaurants-liberty-village-locals-guide'],
  ];
  for (const [query, inventory, url] of cases) {
    assert.equal(gscServedPage(query, inventory), url, query);
    assert.equal(gscServedPage(gscEditorialTitle(query), inventory), url, 'the grammatical question keeps its coverage');
    let messages = [];
    const result = await appendDiscoveredTopics({ version: 1, topics: [] }, [{ kind: 'blog', title: query, source: 'gsc' }], { ...inventory, log: value => { messages = [...messages, value]; } });
    assert.equal(result.added.length, 0, query);
    assert.ok(messages.some(value => value.includes(url)), url);
    const hidden = Object.fromEntries(Object.entries(inventory).map(([key, records]) => [key, records.map(row => ({ ...row, live: false }))]));
    assert.equal(gscServedPage(query, hidden), null, 'unpublished coverage cannot suppress a candidate');
  }
  const category = { services: [{ slug: 'dentists', name: 'Dentist' }] };
  for (const query of ['where are emergency dentists in liberty village', 'where are dentists near parkdale in liberty village']) assert.equal(gscServedPage(query, category), null, 'meaningful qualifiers survive');
});

test('GSC property questions use condo editorial coverage rather than one rental listing', async () => {
  const queries = ['is liberty village a good investment', 'best condo buildings in liberty village'];
  const guide = { slug: 'condo-guide', title: 'Liberty Village Condo Guide', description: 'Buying and investment considerations, plus the best buildings.' };
  const post = { ...guide, slug: 'liberty-village-condo-buying-renting-guide-2026' };
  const listing = { slug: 'downtown-toronto-condo-liberty-village', name: 'Downtown Toronto Condo — Liberty Village', description: 'A compact condo for short-term stays.' };
  for (const query of queries) {
    for (const [inventory, url] of [[{ guides: [guide] }, '/guide/condo-guide'], [{ publishedPosts: [post] }, `/blog/${post.slug}`]]) {
      assert.equal(gscServedPage(query, inventory), url);
      assert.equal((await appendDiscoveredTopics({ version: 1, topics: [] }, [{ kind: 'blog', title: query, source: 'gsc' }], { ...inventory, log: () => {} })).added.length, 0);
    }
    assert.equal(gscServedPage(query, { businesses: [listing] }), null, 'one rental listing does not answer a neighbourhood-wide condo question');
  }
});

test('one primary dentist intent blocks new posts across best/category, blog and guide pages', async () => {
  const cases = [
    { services: [{ slug: 'dentists', name: 'Dentist', pluralName: 'Dentists' }], primary: '/best/dentists' },
    { publishedPosts: [{ slug: 'best-dentists-liberty-village-clinic-reviews-guide-2026', title: 'Best Dentists in Liberty Village: Clinic Reviews Guide 2026' }], primary: '/blog/best-dentists-liberty-village-clinic-reviews-guide-2026' },
    { publishedPosts: [{ slug: 'dentist-liberty-village-complete-guide-2026', title: 'Dentist Liberty Village: The Complete Guide 2026' }], primary: '/blog/dentist-liberty-village-complete-guide-2026' },
    { guides: [{ slug: 'dental-care-guide', title: 'Dental Care in Liberty Village' }], primary: '/guide/dental-care-guide' },
  ];
  for (const { primary, ...inventory } of cases) {
    const reasons = [];
    const result = await appendDiscoveredTopics({ version: 1, topics: [] }, [dentistCandidate], { ...inventory, log: (reason) => reasons.push(reason) });
    assert.equal(result.added.length, 0, primary);
    assert.equal(result.queue.topics.length, 0);
    assert.ok(reasons.some((reason) => reason.includes('intent already served') && reason.includes(primary)), 'log the existing URL rather than silently discard');
  }
});

test('primary-intent guard prefers the category URL and preserves distinct areas, intents and live state', async () => {
  const reasons = [];
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, [dentistCandidate], {
    services: [{ slug: 'dentists', pluralName: 'Dentists' }],
    publishedPosts: [{ slug: 'dentist-liberty-village-complete-guide-2026', title: 'Dentist Liberty Village: Complete Guide' }],
    log: (reason) => reasons.push(reason),
  });
  assert.equal(result.added.length, 0); assert.match(reasons[0], /\/best\/dentists/);
  for (const publishedPosts of [
    [{ slug: 'dentist-parkdale-guide', title: 'Dentist in Parkdale: Complete Guide' }],
    [{ slug: 'dentist-liberty-village-guide', title: 'Dentist in Liberty Village', live: false }],
    [{ slug: 'dentist-liberty-village-guide', title: 'Dentist in Liberty Village', unpublished: true }],
  ]) {
    assert.equal((await appendDiscoveredTopics({ version: 1, topics: [] }, [dentistCandidate], { publishedPosts })).added.length, 1);
  }
  const distinct = await appendDiscoveredTopics({ version: 1, topics: [] }, [
    { ...dentistCandidate, title: 'Emergency Dentists in Liberty Village' },
    { ...dentistCandidate, title: 'Physiotherapy in Liberty Village' },
  ], { services: [{ slug: 'dentists', pluralName: 'Dentists' }] });
  assert.equal(distinct.added.length, 2, 'retain meaningful service qualifiers and other business types');
});

test('discovery CLI reads live category inventory before persisting a new dentist topic', { skip: !process.env.CONTENT_TEST_DATABASE_URL }, async (t) => {
  const handle = await testDb();
  t.after(() => handle.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-primary-intent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'posts.json'), '[]');
  fs.writeFileSync(path.join(root, 'topics.json'), '[]');
  fs.writeFileSync(path.join(root, 'services.json'), JSON.stringify([{ slug: 'dentists', name: 'Dentist', pluralName: 'Dentists' }]));
  fs.writeFileSync(path.join(root, 'businesses.json'), JSON.stringify([1, 2].map(n => ({
    ...syntheticBusiness('dentists', n, 'Synthetic dentist offering dental care in Liberty Village.'), live: true,
  }))));
  fs.writeFileSync(path.join(root, 'topic-queue.json'), JSON.stringify({ version: 1, topics: [] }));
  const moduleUrl = new URL('../../scripts/automation/topic-queue.mjs', import.meta.url).href;
  const script = `
    import { fileURLToPath } from 'node:url';
    globalThis.fetch = async url => String(url).includes('posthog.com')
      ? { ok: true, json: async () => ({ results: [['/best/dentists', 5]] }) }
      : ({ ok: true, json: async () => ({ related_questions: [{ question: 'Best dentists in Liberty Village 2026?' }] }) });
    process.argv = [process.execPath, fileURLToPath(${JSON.stringify(moduleUrl)}), 'discover', ...process.argv.slice(1)];
    await import(${JSON.stringify(moduleUrl)});`;
  const env = { ...process.env, TOPIC_QUEUE_PATH: path.join(root, 'topic-queue.json'), SERPAPI_API_KEY: 'fixture-only' };
  for (const key of ['GOOGLE_APPLICATION_CREDENTIALS', 'CONTENT_DATABASE_URL', 'CONTENT_DATABASE_URL_UNPOOLED', 'POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE', 'GITHUB_OUTPUT']) delete env[key];
  env.CONTENT_DATABASE_URL = handle.url;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /added=0/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'topic-queue.json'))).topics.length, 0);
  assert.match(result.stderr, /intent already served.*\/best\/dentists/);
  // Exercise the actual CLI parser with an eligible SEO landing on the same category.
  const withAnalytics = { ...env, POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE: 'fixture-only' };
  const run = (...args) => spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', ...args], { env: withAnalytics, encoding: 'utf8' });
  const weekly = run('--kind', 'blog');
  assert.equal(weekly.status, 0, weekly.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.TOPIC_QUEUE_PATH)).topics, []);
  const mixed = run();
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.TOPIC_QUEUE_PATH)).topics.map(row => [row.kind, row.title]), [['seo', 'Dentists in Liberty Village, Toronto']]);
  console.log('LIVE discovery CLI: /best/dentists already serves blog intent, weekly added=0, standalone added one localized SEO row');
});

test('GSC poor-position high demand outranks well-ranked query; rising demand and missing page contribute', () => {
  const candidates = candidatesFromGsc(current, [{ keys: ['https://libertyvillage.co/directory', 'liberty village coffee'], impressions: 200 }], { publishedPosts: [{ title: 'Gym directory guide in Liberty Village, Toronto' }] });
  const ranked = rankTopicCandidates(candidates);
  assert.equal(ranked[0].growth.targetQuery, 'liberty village coffee');
  assert.equal(ranked[0].growth.impressionGrowth, 4);
  assert.equal(ranked[0].growth.noMatchingPage, true);
  assert.equal(ranked[1].growth.noMatchingPage, false);
  assert.ok(ranked[0].growth.score > ranked[1].growth.score);
});

test('planner respects learned action/page/query weights, with neutral unseen groups', () => {
  const candidates = [
    { title: 'A', kind: 'blog', growth: { impressions: 500, position: 15, actionKind: 'new_post', pageType: 'blog', queryType: 'local-intent' } },
    { title: 'B', kind: 'seo', growth: { impressions: 500, position: 15, actionKind: 'refresh', pageType: 'guide', queryType: 'informational' } },
    { title: 'C', kind: 'seo', growth: { impressions: 500, position: 15, actionKind: 'refresh', pageType: 'directory', queryType: 'business-name' } },
  ];
  const ranked = rankTopicCandidates(candidates, [
    { actionKind: 'new_post', pageType: 'blog', queryType: 'local-intent', weight: 0.5 },
    { actionKind: 'refresh', pageType: 'guide', queryType: 'informational', weight: 2 },
  ]);
  assert.deepEqual(ranked.map((x) => x.title), ['B', 'C', 'A']);
});

test('snippet learning is distinct from full refresh learning for the same page/query group', () => {
  const growth = { impressions: 500, position: 15, actionKind: 'refresh', pageType: 'blog', queryType: 'local-intent' };
  const ranked = rankTopicCandidates([
    { title: 'Snippet', kind: 'seo', growth: { ...growth, actionType: 'snippet' } },
    { title: 'Full refresh', kind: 'seo', growth },
  ], [
    { actionKind: 'refresh', actionType: 'snippet', pageType: 'blog', queryType: 'local-intent', weight: 0.5 },
    { actionKind: 'refresh', actionType: 'refresh', pageType: 'blog', queryType: 'local-intent', weight: 2 },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.title), ['Full refresh', 'Snippet']);
  assert.equal(ranked[0].growth.actionType, 'refresh');
});

test('ranked demand survives existing near-duplicate filter with evidence in queue rationale', async () => {
  const candidates = rankTopicCandidates(candidatesFromGsc([...current, { ...current[0], keys: ['https://libertyvillage.co', 'coffee liberty village'], impressions: 10 }]));
  const discoveries = candidates.map(({ growth, ...entry }) => ({ ...entry, rationale: entry.rationale + '\nGrowth hints: ' + JSON.stringify(growth) }));
  const { added, queue } = await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries);
  assert.equal(added.length, 2);
  assert.equal(growthHints(queue.topics[0]).targetQuery, 'liberty village coffee');
  assert.equal((await appendDiscoveredTopics(queue, discoveries)).added.length, 0);
  assert.equal((await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries, { publishedPosts: [{ title: 'Coffee shop directory guide in Liberty Village, Toronto' }] })).added.length, 1);
});

test('local hooks reuse directory names, exact street facts and supported real photo paths', () => {
  const businesses = [1, 2].map(n => ({ ...syntheticBusiness('barbers', n, 'Synthetic beard services.'), image: `/images/synthetic-${n}.jpg` }));
  const hints = localEvidenceHints({ title: 'Beard services at barbers in Liberty Village' }, businesses);
  assert.ok(hints.length > 0);
  for (const hint of hints) {
    const original = businesses.find((r) => r.slug === hint.recordId);
    assert.equal(hint.name, original.name);
    assert.ok(hint.facts.some((f) => f.field === 'address' && f.value === original.address));
    if (hint.photo) assert.equal(hint.photo, original.image);
  }
});

test('PostHog query executes and resulting candidate carries local hooks; error text is redacted', async (t) => {
  const names = ['GOOGLE_APPLICATION_CREDENTIALS', 'SERPAPI_API_KEY', 'POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE'];
  const saved = Object.fromEntries(names.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; for (const key of names) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS; delete process.env.SERPAPI_API_KEY;
  process.env.POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE = 'private-test-token';
  let request;
  globalThis.fetch = async (url, options) => { request = JSON.parse(options.body); return { ok: true, json: async () => ({ results: [['/guide/beard-services-at-barbers', 20]] }) }; };
  const found = await discoverTopics({ now: new Date('2026-10-26T10:00:00Z'), weights: [], publishedPosts: [],
    businesses: [1, 2].map(n => syntheticBusiness('barbers', n, 'Synthetic beard services.')),
    guides: [{ slug: 'beard-services-at-barbers', title: 'Beard services at barbers in Liberty Village' }] });
  assert.match(request.query.query, /SELECT properties.landing_path/);
  const seo = found.filter((entry) => entry.kind === 'seo');
  assert.equal(seo.length, 1);
  assert.ok(growthHints(seo[0]).localEvidence.length > 0);
  assert.ok(found.filter((entry) => entry.kind === 'blog').every((entry) => entry.source === 'verified-directory-fallback'));
  const warnings = t.mock.method(console, 'warn', () => {});
  globalThis.fetch = async () => { throw Error('private-test-token https://secret-host'); };
  assert.deepEqual(await discoverTopics({ weights: [], businesses: [] }), []);
  assert.equal(warnings.mock.callCount(), 2);
  for (const call of warnings.mock.calls) assert.doesNotMatch(call.arguments[0], /private-test-token|secret-host/);
});

const supplyNow = new Date('2026-12-06T12:00:00.000Z');
const syntheticBusiness = (category, n, description) => ({
  slug: `synthetic-${category}-${n}`, name: `Synthetic ${category} ${n}`, category, description,
  address: `${n} Synthetic Street, Toronto`, hours: 'Daily', website: `https://synthetic-${category}-${n}.example`,
});
const syntheticDiscovery = (options) => discoverTopics({
  now: supplyNow, publishedPosts: [], weights: [],
  gscDiscover: async () => [], posthogDiscover: async () => [], serpDiscover: async () => [], ...options,
});

test('directory discovery attaches the same facet sources and verbatim premise facts through admission', async () => {
  const unrelated = Array.from({ length: 5 }, (_, n) => syntheticBusiness('restaurants', n, 'Synthetic Italian dining.'));
  const matching = [1, 2].map(n => ({ ...syntheticBusiness('barbers', n, 'Synthetic grooming appointments.'), proTip: 'Ask about beard services.' }));
  const businesses = [...unrelated, ...matching];
  const services = [{ slug: 'barbers', pluralName: 'Barbers' }];
  const found = await syntheticDiscovery({ businesses, services });
  const result = await admitTopics({ version: 1, topics: [] }, found, { businesses, services, now: supplyNow });
  const beard = result.added.find(row => /\bbeard\b/i.test(row.title));
  assert.ok(beard, 'the supported facet reaches the proposed submission');
  const built = buildSourcePack({ topic: beard.title, businesses, now: supplyNow });
  assert.equal(built.ok, true);
  const hints = growthHints(beard).localEvidence;
  assert.deepEqual(hints.map(row => row.recordId), built.pack.sources.map(row => row.id));
  assert.match(beard.rationale, /2 matching records/);
  for (const hint of hints) {
    const source = built.pack.sources.find(row => row.id === hint.recordId);
    assert.deepEqual(hint.provenance, source.provenance);
    assert.ok(hint.facts.some(fact => fact.field === 'proTip' && fact.value === 'Ask about beard services.'));
    assert.deepEqual(hint.facts, source.claims.map(({ field, verbatim }) => ({ field, value: verbatim })));
  }
  assert.ok(result.added.some(row => /Italian dining/.test(row.title)), 'unrelated supported facet is retained');
  const reordered = await syntheticDiscovery({ businesses: [...unrelated].reverse().concat(matching), services });
  const again = await admitTopics({ version: 1, topics: [] }, reordered, { businesses, services, now: supplyNow });
  assert.deepEqual(growthHints(again.added.find(row => /\bbeard\b/i.test(row.title))).localEvidence, hints);
  const insufficient = [unrelated[0], matching[0], { ...matching[1], live: false }];
  assert.ok(!(await syntheticDiscovery({ businesses: insufficient })).some(row => /\bbeard\b/i.test(row.title)));
  assert.equal((await admitTopics({ version: 1, topics: [] }, [beard], { businesses: insufficient, now: supplyNow })).added.length, 0);
  const forged = structuredClone(built.pack);
  forged.sources[0].claims[0].verbatim = 'Invented evidence';
  assert.equal(verifySourcePack(forged, { businesses, now: supplyNow }).ok, false);
  assert.equal(validateRecord('topic-queue', beard.key, { ...beard, key: 'wrong' }).ok, false);
  console.log('LIVE synthetic discovery -> admission: 5 unrelated + 2 facet records => 2 matching hints with premise/provenance; reorder stable; insufficient and forged evidence refused');
});

test('directory evidence stays bounded without overstating selected sources', async () => {
  const businesses = Array.from({ length: 15 }, (_, n) => syntheticBusiness('barbers', n, 'Synthetic beard services.'));
  const found = await syntheticDiscovery({ businesses });
  const result = await admitTopics({ version: 1, topics: [] }, found, { businesses, now: supplyNow });
  assert.equal(result.added.length, 1);
  const hints = growthHints(result.added[0]).localEvidence;
  const built = buildSourcePack({ topic: result.added[0].title, businesses, now: supplyNow });
  assert.equal(hints.length, 5);
  assert.deepEqual(hints.map(row => row.recordId), built.pack.sources.slice(0, 5).map(row => row.id));
  assert.match(result.added[0].rationale, /12 matching records/);
});

test('new analytics SEO needs an existing relevant target before joining the submission batch', async () => {
  const businesses = [1, 2].map(n => syntheticBusiness('barbers', n, 'Synthetic beard services.'));
  const title = 'Beard services at barbers in Liberty Village';
  const guides = [{ slug: 'beard-services', title, description: 'Synthetic local barber guide.' }];
  const supported = { kind: 'seo', title, source: 'implicit-discovery', rationale: 'Synthetic analytics landing',
    growth: { url: 'https://libertyvillage.co/guide/beard-services', pageType: 'guide' } };
  const unsupported = [
    { ...supported, title: 'Synthetic activity', growth: {} },
    { ...supported, growth: { url: 'https://libertyvillage.co/guide/unknown' } },
    { ...supported, title: 'Synthetic activity in Liberty Village' },
    { ...supported, growth: { url: 'https://elsewhere.example/guide/beard-services' } },
  ];
  const inventory = { businesses, guides, now: supplyNow };
  const found = await syntheticDiscovery({ ...inventory, posthogDiscover: async () => [...unsupported, supported] });
  assert.deepEqual(found.filter(row => row.kind === 'seo').map(row => row.title), [title]);
  const admitted = await admitTopics({ version: 1, topics: [] }, found, inventory);
  const seo = admitted.added.filter(row => row.kind === 'seo');
  assert.equal(seo.length, 1);
  assert.equal(seo[0].source, 'implicit-discovery');
  assert.equal(growthHints(seo[0]).url, supported.growth.url);
  assert.deepEqual(growthHints(seo[0]).localEvidence.map(row => row.recordId), businesses.map(row => row.slug));
  const direct = unsupported.map(({ growth, ...row }) => ({ ...row, rationale: row.rationale + '\nGrowth hints: ' + JSON.stringify({ ...growth, localEvidence: growthHints(seo[0]).localEvidence }) }));
  assert.equal((await admitTopics({ version: 1, topics: [] }, direct, inventory)).added.length, 0, 'direct proposals cannot bypass target validation with copied hints');
  for (const overrides of [
    { guides: [{ ...guides[0], live: false }] }, { guides: [{ ...guides[0], liveRev: 0 }] }, { guides: [{ ...guides[0], draft: true }] },
    { businesses: [1, 2].map(n => syntheticBusiness('restaurants', n, 'Synthetic Italian dining.')) },
    { businesses: [businesses[0]] },
  ]) {
    const discoveries = await syntheticDiscovery({ ...inventory, ...overrides, posthogDiscover: async () => [supported] });
    assert.equal(discoveries.filter(row => row.kind === 'seo').length, 0);
    assert.equal((await admitTopics({ version: 1, topics: [] }, seo, { ...inventory, ...overrides })).added.length, 0);
  }
  console.log('LIVE synthetic analytics -> discovery -> admission: unsupported/unknown/irrelevant/locality-only SEO excluded; grounded existing guide SEO retained unchanged');
});

test('existing directory SEO is grounded in its own record rather than unrelated catalog facts', async () => {
  const business = syntheticBusiness('barbers', 1, 'Synthetic beard services.');
  const candidate = { kind: 'seo', title: business.name, source: 'implicit-discovery', rationale: 'Synthetic landing',
    growth: { url: `https://libertyvillage.co/directory/${business.slug}` } };
  const found = await syntheticDiscovery({ businesses: [business], posthogDiscover: async () => [candidate] });
  const result = await admitTopics({ version: 1, topics: [] }, found, { businesses: [business], now: supplyNow });
  assert.equal(result.added.length, 1);
  assert.deepEqual(growthHints(result.added[0]).localEvidence.map(row => row.recordId), [business.slug]);
});

test('discovery preserves old rows and keys with exactly nine retirements and sixteen new admissions', async () => {
  const businesses = DIRECTORY_FACETS.slice(0, 16).flatMap(({ label }, n) => [1, 2].map(i => syntheticBusiness('restaurants', n * 2 + i, `Synthetic ${label}.`)));
  const oldTitle = 'Synthetic occupied directory question';
  const old = Array.from({ length: 24 }, (_, n) => {
    const branchPrefix = `blog/legacy-${n}-`;
    return { key: topicKey('blog', oldTitle, branchPrefix), kind: 'blog', title: oldTitle, source: 'gsc',
      rationale: 'Synthetic baseline\nGrowth hints: ' + JSON.stringify({ score: n, supply: { origin: 'legacy' }, retained: n }),
      addedAt: '2026-11-01T00:00:00.000Z', attempts: n, branchPrefix };
  });
  const legacySeo = { key: topicKey('seo', 'Legacy ungrounded SEO', 'seo/auto-'), kind: 'seo', title: 'Legacy ungrounded SEO', source: 'implicit-discovery',
    rationale: 'Preserve old unsupported row', addedAt: '2026-11-01T00:00:00.000Z', attempts: 2, branchPrefix: 'seo/auto-' };
  const queue = { version: 1, topics: [...old, legacySeo] };
  const before = structuredClone(queue);
  const inventory = { businesses, publishedPosts: [{ slug: 'synthetic-occupied', title: oldTitle }], now: supplyNow };
  const found = await syntheticDiscovery(inventory);
  const result = await admitTopics(queue, found, inventory);
  assert.equal(result.retired.length, 9);
  assert.equal(result.added.length, 16);
  assert.equal(result.queue.topics.length, before.topics.length + 16);
  assert.deepEqual(queue, before, 'input snapshot is never mutated');
  for (const original of before.topics) {
    const after = result.queue.topics.find(row => row.key === original.key);
    assert.ok(after, 'every old key remains');
    const retired = result.retired.find(row => row.key === original.key);
    if (retired) {
      assert.equal(validTopicRetirement(original, after, { ...inventory, queue: before.topics }), true);
      assert.deepEqual(after, withTopicSupplyMetadata(original, { retired: growthHints(after).supply.retired }));
    } else assert.deepEqual(after, original);
  }
  assert.equal((await admitTopics(result.queue, found, inventory)).added.length, 0, 'duplicate discoveries stay refused');
  const consumed = checkTopicGroundability({ ...found[0], businesses }).fingerprint;
  const occupied = checkTopicGroundability({ ...found[1], businesses }).fingerprint;
  const refused = await admitTopics({ version: 1, topics: [] }, found, { ...inventory, consumedFingerprints: [consumed], occupiedFingerprints: [occupied] });
  assert.equal(refused.added.length, 14);
  assert.equal(refused.rejected['duplicate intent'], 2);
  console.log('LIVE synthetic safety: 25 old rows retained, only 9 authorized retirement metadata updates + 16 new rows = 25 mutations; duplicate and consumed/occupied refusals retained');
});

test('GSC evidence follows the editorial topic while retaining the original demand query', async () => {
  const businesses = ['restaurants', 'gyms'].flatMap(category => [1, 2].map(n =>
    syntheticBusiness(category, n, category === 'gyms' ? 'Gym and fitness.' : 'Cheap meals.')));
  const query = 'cheap gyms liberty village';
  const found = await syntheticDiscovery({ businesses, gscDiscover: async () => candidatesFromGsc([{ query, impressions: 20 }]) });
  const result = await admitTopics({ version: 1, topics: [] }, found, { businesses, now: supplyNow });
  const guide = result.added.find(row => row.source === 'gsc');
  assert.match(guide.title, /Gym directory guide/);
  assert.equal(growthHints(guide).targetQuery, query);
  assert.deepEqual(growthHints(guide).localEvidence.map(row => row.recordId), ['synthetic-gyms-1', 'synthetic-gyms-2']);
});

test('question words alone cannot qualify businesses as evidence', async () => {
  const unrelated = [1, 2].map(n => syntheticBusiness('restaurants', n, 'You can get cheap meals here.'));
  const matching = [1, 2].map(n => syntheticBusiness('spas', n, 'Massage therapy.'));
  const gscDiscover = async () => candidatesFromGsc([{ query: 'where can I get a massage in liberty village', impressions: 20 }]);
  const discover = async businesses => (await syntheticDiscovery({ businesses, gscDiscover })).find(row => row.source === 'gsc');
  assert.equal(Boolean(await discover(unrelated)), false);
  const supported = await discover([...unrelated, ...matching]);
  assert.deepEqual(growthHints(supported).localEvidence.map(row => row.recordId), matching.map(row => row.slug));
});

test('GSC superlatives and generic place descriptions cannot supply haircut evidence', async () => {
  const businesses = [1, 2].flatMap(n => [
    syntheticBusiness('restaurants', n, 'A good place for a meal.'),
    syntheticBusiness('barbers', n, 'Haircuts by appointment.'),
  ]);
  for (const query of ['Where can I get a good haircut in Liberty Village?', 'What is the best place for a haircut in Liberty Village?']) {
    const found = await syntheticDiscovery({ businesses, gscDiscover: async () => candidatesFromGsc([{ query, impressions: 20 }]) });
    const result = await admitTopics({ version: 1, topics: [] }, found, { businesses, now: supplyNow });
    assert.deepEqual(growthHints(result.added.find(row => row.source === 'gsc')).localEvidence.map(row => row.recordId),
      ['synthetic-barbers-1', 'synthetic-barbers-2'], query);
  }
});

test('weekly discovery excludes analytics SEO while standalone discovery localizes grounded landing titles', async () => {
  const businesses = [1, 2].map(n => syntheticBusiness('bakeries', n, 'Sourdough and things to try.'));
  const guide = { slug: 'things-to-do', title: 'Things to Do in Liberty Village', content: businesses.map(b => b.name).join(' and ') };
  const landing = { kind: 'seo', title: 'Things To Do', source: 'implicit-discovery', rationale: 'Landing',
    growth: { url: 'https://libertyvillage.co/guide/things-to-do' } };
  let calls = 0;
  const inventory = { businesses, guides: [guide], now: supplyNow, posthogDiscover: async () => { calls++; return [landing]; } };
  const weekly = await syntheticDiscovery({ ...inventory, blogOnly: true });
  assert.equal(calls, 0);
  assert.ok(weekly.some(row => /Sourdough/.test(row.title)));
  assert.ok(weekly.every(row => row.kind === 'blog'));
  const scheduled = await syntheticDiscovery(inventory);
  assert.equal(calls, 1);
  const queue = { version: 1, topics: [] };
  const seo = (await admitTopics(queue, scheduled, inventory)).added.find(row => row.kind === 'seo');
  assert.equal(seo.title, 'Things To Do in Liberty Village, Toronto');
  assert.equal(growthHints(seo).url, landing.growth.url);
  assert.deepEqual(growthHints(seo).localEvidence.map(row => row.recordId), businesses.map(b => b.slug));
  const existing = { ...seo, kind: 'blog', title: seo.title.toLowerCase(), key: topicKey('blog', seo.title, 'blog/auto-') };
  assert.equal((await admitTopics({ ...queue, topics: [existing] }, [landing], inventory)).added.length, 0);
  const unrelated = { ...inventory, guides: [{ ...guide, content: 'Other things to try.' }] };
  assert.equal((await admitTopics(queue, [seo], unrelated)).added.length, 0);
  assert.equal((await syntheticDiscovery(unrelated)).some(row => row.kind === 'seo'), false);
});

test('category landing evidence excludes incidental keyword matches outside the service', async () => {
  const records = [1, 2].map(n => syntheticBusiness('banks', n, 'Local banks.'));
  const unrelated = [1, 2].map(n => syntheticBusiness('barbers', n, 'Near banks.'));
  const landing = { kind: 'seo', title: 'Banks', source: 'implicit-discovery', rationale: 'Landing',
    growth: { url: 'https://libertyvillage.co/best/banks' } };
  const inventory = { businesses: [...unrelated, ...records], services: [{ slug: 'banks', pluralName: 'Banks' }], now: supplyNow };
  const rows = await admitTopics({ version: 1, topics: [] }, [landing], inventory);
  assert.deepEqual(growthHints(rows.added[0]).localEvidence.map(row => row.recordId), records.map(b => b.slug));
  assert.equal((await admitTopics({ version: 1, topics: [] }, [landing], { ...inventory, businesses: unrelated })).added.length, 0);
});

test('specialty refills need two live records with the same service and documented offering', async () => {
  const gyms = [1, 2].map(n => syntheticBusiness('gyms', n, 'Group fitness classes.'));
  const unrelated = [1, 2].map(n => syntheticBusiness('restaurants', n, 'Group fitness classes nearby.'));
  const vague = syntheticBusiness('gyms', 3, 'Personal coaching only.');
  const inventory = { businesses: [...unrelated, vague, ...gyms], now: supplyNow };
  const found = await syntheticDiscovery({ ...inventory, blogOnly: true });
  const row = found.find(entry => entry.title === 'Group fitness classes at gyms in Liberty Village, Toronto');
  assert.ok(row);
  const queue = { version: 1, topics: [] };
  const { added } = await admitTopics(queue, [row], inventory);
  assert.deepEqual(growthHints(added[0]).localEvidence.map(f => f.recordId), gyms.map(g => g.slug));
  for (const businesses of [[...unrelated, vague, gyms[0]], [gyms[0], { ...gyms[1], live: false }]]) {
    assert.equal((await admitTopics(queue, [row], { businesses })).added.length, 0);
  }
  const repeat = await admitTopics({ ...queue, topics: added }, [row], inventory);
  assert.equal(repeat.added.length, 0);
});

test('coffee and pastry comparisons require both facts, without changing general coffee guides', async () => {
  const cafes = [1, 2].map(n => syntheticBusiness('coffee-shops', n, 'Pastries with espresso.'));
  const coffee = syntheticBusiness('coffee-shops', 3, 'Espresso bar.');
  const bakery = syntheticBusiness('coffee-shops', 4, 'Fresh pastries.');
  const other = syntheticBusiness('restaurants', 1, 'Espresso and pastries.');
  const businesses = [...cafes, coffee, bakery, other];
  const topic = 'Coffee shops serving espresso and pastries';
  for (const title of [topic, topic + ' in Liberty Village, Toronto']) {
    const built = buildSourcePack({ businesses, topic: title, now: supplyNow });
    assert.deepEqual(built.pack.sources.map(s => s.id), cafes.map(c => c.slug));
    assert.ok(verifySourcePack(built.pack, { businesses, now: supplyNow }).ok);
    assert.equal(buildSourcePack({ businesses: [cafes[0], coffee, bakery, other], topic: title, now: supplyNow }).ok, false);
  }
  const general = buildSourcePack({ businesses, topic: 'Espresso and pastries', now: supplyNow });
  assert.ok(general.pack.sources.some(s => s.id === coffee.slug));
  assert.ok(general.pack.sources.some(s => s.id === other.slug));
});
