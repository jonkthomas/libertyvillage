import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { claimWeeklyInventoryDiscovery, eligibleInventory, inspectTopicSupply, recordTopicSupplyIncident, runInventoryRefill, runWeeklyBlog, topicSupplyInputIdentity } from '../../ops/exedev-runner/runner.mjs';
import { appendDiscoveredTopics, discoverTopics, evaluateTopicEligibility, topicSupplyMetadata, validTopicRetirement } from '../../scripts/automation/topic-queue.mjs';
import { createWorld, modules, topic } from './fake-cadence.mjs';

const cuisines = ['Italian', 'Thai', 'Japanese', 'Korean', 'Indian', 'Greek', 'Mexican', 'French', 'Vietnamese', 'Lebanese', 'Turkish', 'Ethiopian', 'Spanish', 'Portuguese', 'Caribbean', 'Chinese'];
export const supplyFixture = () => ({
  queue: cuisines.map((name) => topic(name.toLowerCase(), `${name} dining in Liberty Village`)),
  businesses: cuisines.flatMap((name) => [1, 2].map((n) => ({ slug: `${name.toLowerCase()}-${n}`, name: `${name} Kitchen ${n}`, category: 'restaurants',
    description: `${name} cuisine and neighbourhood dining.`, address: `${n} Liberty Street, Toronto`, hours: 'Daily', website: `https://${name.toLowerCase()}-${n}.example` }))),
});
const census = (world, consumed = []) => eligibleInventory({ deps: world.deps, request: {}, consumed: new Set(consumed), weekFingerprints: new Set(), reservedCategories: new Set() },
  { queue: { topics: world.queue }, businesses: world.businesses, posts: world.posts, services: world.services, topics: world.topics });

test('real eligibility census: 30 duplicate, occupied, unsupported and malformed rows yield zero', (t) => {
  const fixture = supplyFixture();
  const world = createWorld({ ...fixture, queue: [
    ...Array.from({ length: 25 }, (_, n) => topic(`duplicate-${n}`, fixture.queue[0].title)),
    ...['Pet-Friendly Restaurants in Liberty Village', 'Parking at 34 Hanna Ave in Liberty Village', 'Liberty Village concert 2026', 'Coffee in Parkdale'].map((title, n) => topic(`bad-${n}`, title)),
    { kind: 'blog', key: 'bad', title: null },
  ] });
  t.after(() => world.cleanup());
  const occupied = evaluateTopicEligibility(fixture.queue[0], { businesses: fixture.businesses }).fingerprint;
  const result = census(world, [occupied]);
  assert.equal(result.normal, 0);
  assert.equal(result.low, true);
  assert.equal(Object.values(result.rejected).reduce((a, b) => a + b, 0), 30);
  console.log('LIVE census: 30 unusable queue rows => eligible normal 0');
});

test('16 qualified disjoint normal intents saturate honestly; scan past first 100 duplicates', (t) => {
  const fixture = supplyFixture();
  const world = createWorld({ ...fixture, queue: [...Array.from({ length: 110 }, (_, n) => topic(`duplicate-${n}`, 'Pet-Friendly Restaurants in Liberty Village')), ...fixture.queue] });
  t.after(() => world.cleanup());
  const result = census(world);
  assert.equal(result.normal, 16);
  assert.equal(result.normalLabel, '≥16');
  assert.equal(result.weeksLabel, '≥8');
  assert.equal(result.targetMet, true);
  assert.equal(result.scanned, 126);
  const sourceIds = fixture.queue.flatMap((entry) => evaluateTopicEligibility(entry, { businesses: fixture.businesses }).pack.sources.map((source) => source.id));
  assert.equal(sourceIds.length, new Set(sourceIds).size);
  console.log('LIVE census: 110 rejected + 16 grounded disjoint intents => eligible normal ≥16, ≥8 weeks');
});

test('7/8 low-water and 15/16 target; incident persists until observed recovery', (t) => {
  const fixture = supplyFixture();
  const world = createWorld(fixture);
  t.after(() => world.cleanup());
  for (const n of [7, 8, 15, 16]) {
    world.queue = fixture.queue.slice(0, n);
    const result = census(world);
    assert.equal(result.low, n < 8);
    assert.equal(result.targetMet, n >= 16);
    assert.equal(result.shortfall, 16 - n);
  }
  world.queue = fixture.queue.slice(0, 7);
  const one = recordTopicSupplyIncident(world.stateRoot, 'staging', '2026-09-28', census(world));
  const two = recordTopicSupplyIncident(world.stateRoot, 'staging', '2026-10-05', census(world));
  assert.equal(one.id, two.id);
  assert.equal(two.normal, 7);
  assert.equal(two.owner, 'topic-discovery');
  assert.ok(two.nextAction);
  world.queue = fixture.queue.slice(0, 8);
  assert.equal(recordTopicSupplyIncident(world.stateRoot, 'staging', '2026-10-05', census(world)), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(world.stateRoot, 'topic-supply/staging/incident.json'))).state, 'recovered');
});

test('seasonal window is revalidated before use and cannot pad evergreen eight-week stock', (t) => {
  const fixture = supplyFixture();
  fixture.queue[0].rationale += '\nGrowth hints: ' + JSON.stringify({ supply: { window: { from: '2026-09-01', through: '2026-09-30' } } });
  const world = createWorld(fixture);
  t.after(() => world.cleanup());
  assert.equal(census(world).normal, 15);
  assert.equal(census(world).seasonal, 1);
  world.now = new Date('2026-10-01T12:00:00Z');
  const checked = evaluateTopicEligibility(fixture.queue[0], { businesses: fixture.businesses, now: world.now });
  assert.equal(checked.reason, 'outside seasonal window');
  assert.equal(census(world).seasonal, 0);
});

test('bounded census reports unavailable when queue exceeds supported scan', (t) => {
  const world = createWorld({ queue: Array.from({ length: modules.SUPPLY.maxRows + 1 }, (_, n) => topic(`bad-${n}`, 'Pet-Friendly Restaurants in Liberty Village')) });
  t.after(() => world.cleanup());
  const result = census(world);
  assert.equal(result.complete, false);
  assert.equal(result.low, null);
  assert.equal(result.normalLabel, 'unavailable');
  assert.equal(result.shortfall, null);
});

test('GSC outage uses labeled verified directory fallback, admits sixteen, and refuses empty facts', async (t) => {
  const fixture = supplyFixture();
  const sourceStatus = [];
  const options = { ...fixture, services: [{ slug: 'restaurants', name: 'Restaurants' }], weights: [],
    gscDiscover: async () => { throw new Error('fixture outage'); }, posthogDiscover: async () => [], serpDiscover: async () => [],
    onSourceStatus: (status) => sourceStatus.push(status) };
  const discoveries = await discoverTopics(options);
  assert.equal(discoveries.length, 16);
  assert.ok(discoveries.every((entry) => entry.source === 'verified-directory-fallback' && entry.rationale.includes('/best/restaurants')));
  assert.deepEqual(sourceStatus, [{ gsc: 'unavailable', fallback: 'verified-directory' }]);
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries, fixture);
  assert.equal(result.added.length, 16);
  const world = createWorld({ ...fixture, queue: result.queue.topics });
  t.after(() => world.cleanup());
  assert.equal(census(world).normalLabel, '≥16');
  assert.deepEqual(await discoverTopics({ ...options, businesses: [] }), []);
  assert.equal((await appendDiscoveredTopics({ version: 1, topics: [] }, discoveries, { businesses: [] })).added.length, 0);
  console.log('LIVE discovery: GSC outage => verified directory fallback => 16 admitted => census ≥16; no facts => zero');
});

test('admission refuses canonical best/guide, occupied/consumed, unsupported event/parking and bad locality', async () => {
  const fixture = supplyFixture();
  const input = [
    'Best Restaurants in Liberty Village', 'Parking Guide', 'Liberty Village festival this weekend', '34 Hanna Ave Parking',
    'Italian dining in Parkdale', fixture.queue[0].title, fixture.queue[1].title,
  ].map((title) => ({ kind: 'blog', title, source: 'verified-directory', rationale: 'fixture' }));
  const fingerprint = (n) => evaluateTopicEligibility(fixture.queue[n], fixture).fingerprint;
  const result = await appendDiscoveredTopics({ version: 1, topics: [] }, input, { ...fixture,
    services: [{ slug: 'restaurants', pluralName: 'Restaurants' }], guides: [{ slug: 'parking-guide', title: 'Parking Guide' }],
    consumedFingerprints: [fingerprint(0)], occupiedFingerprints: [fingerprint(1)] });
  assert.equal(result.added.length, 0);
  assert.equal(Object.values(result.rejected).reduce((a, b) => a + b, 0), 7);
  assert.equal(result.rejected['unsupported event premise'], 1);
  assert.equal(result.rejected['unsupported-operational-premise'], 1);
  assert.equal(result.rejected['outside Liberty Village'], 1);
});

test('retirement preserves rows and admits only durable duplicate/consumed rationale updates', async () => {
  const fixture = supplyFixture();
  const queue = { version: 1, topics: [topic('a', fixture.queue[0].title), topic('b', fixture.queue[0].title), topic('c', fixture.queue[1].title), topic('d', fixture.queue[2].title)] };
  const fingerprint = (n) => evaluateTopicEligibility(fixture.queue[n], fixture).fingerprint;
  const inventory = { ...fixture, consumedFingerprints: [fingerprint(1)], occupiedFingerprints: [fingerprint(2)] };
  const result = await appendDiscoveredTopics(queue, [], inventory);
  assert.equal(result.retired.length, 2);
  assert.equal(result.queue.topics.length, 4);
  for (const row of result.retired) {
    const original = queue.topics.find((entry) => entry.key === row.key);
    assert.equal(validTopicRetirement(original, row, { ...inventory, queue: queue.topics }), true);
    assert.equal(validTopicRetirement(original, { ...row, attempts: 99 }, { ...inventory, queue: queue.topics }), false);
  }
  assert.equal(topicSupplyMetadata(result.queue.topics.find((row) => row.key === 'd')).retired, undefined, 'temporary occupation is not permanent consumption');
  assert.equal(evaluateTopicEligibility(result.retired[0], fixture).reason, 'retired intent');
});

test('failed refill retries unchanged input with a fresh key; successful/empty input stops and weekly cap bounds changes', (t) => {
  const world = createWorld(supplyFixture());
  t.after(() => world.cleanup());
  const input = topicSupplyInputIdentity({ snapshot: { queue: { topics: world.queue }, businesses: world.businesses } });
  const slots = [];
  let attempts = 0;
  const options = { root: world.stateRoot, target: 'staging', week: '2026-09-28', input, lookup: () => null,
    discover: () => { if (++attempts === 1) throw new Error('source unavailable'); }, submit: (slot) => { slots.push(slot); return { id: 42, success: true }; } };
  assert.throws(() => runInventoryRefill(options), /source unavailable/);
  assert.equal(runInventoryRefill(options).success, true);
  assert.match(slots[0], /-2$/);
  assert.equal(runInventoryRefill(options).noChanges, true);
  assert.equal(attempts, 2);
  for (let n = 0; n < 8; n++) runInventoryRefill({ ...options, input: String(n).repeat(64), submit: () => ({ id: null, success: true }) });
  assert.equal(attempts, 6, 'week cap includes all input identities');
  console.log('LIVE refill: failed input retried as attempt 2; repeated success suppressed; six-attempt weekly cap enforced');
});

test('pending publication resumes the same key without rediscovery; rejected publication permits a bounded fresh attempt', (t) => {
  const world = createWorld(supplyFixture());
  t.after(() => world.cleanup());
  let discoveryCalls = 0;
  let resumedSlot;
  const input = 'a'.repeat(64);
  const options = { root: world.stateRoot, target: 'staging', week: '2026-09-28', input, lookup: () => null,
    discover: () => { discoveryCalls++; }, submit: (slot) => { resumedSlot = slot; throw new Error('publish or propagation pending'); } };
  assert.throws(() => runInventoryRefill(options), /propagation pending/);
  assert.equal(runInventoryRefill({ ...options, lookup: (slot) => { assert.equal(slot, resumedSlot); return { id: 42, success: true }; } }).success, true);
  assert.equal(discoveryCalls, 1);
  const rejectedInput = 'b'.repeat(64);
  assert.throws(() => runInventoryRefill({ ...options, input: rejectedInput, submit: () => { throw new Error('gate blocked or rejected'); } }), /blocked or rejected/);
  assert.equal(runInventoryRefill({ ...options, input: rejectedInput, submit: () => ({ id: 43, success: true }) }).success, true);
  assert.equal(discoveryCalls, 3);
});

test('repeated failures stop after three same-input attempts and a crash without submission can retry', (t) => {
  const world = createWorld(supplyFixture());
  t.after(() => world.cleanup());
  let attempts = 0;
  const options = { root: world.stateRoot, target: 'staging', week: '2026-09-28', input: 'a'.repeat(64), lookup: () => null,
    discover: () => { attempts++; throw new Error('unavailable'); }, submit: () => assert.fail('source failed') };
  for (let n = 0; n < 3; n++) assert.throws(() => runInventoryRefill(options), /unavailable/);
  assert.equal(runInventoryRefill(options).noChanges, true);
  assert.equal(attempts, 3);
  const interrupted = { ...options, input: 'b'.repeat(64), discover: () => { attempts++; }, submit: () => ({ id: 44, success: true }) };
  claimWeeklyInventoryDiscovery(world.stateRoot, interrupted.target, interrupted.week, interrupted.input);
  assert.equal(runInventoryRefill(interrupted).success, true, 'interrupted claim with no submission gets a fresh bounded attempt');
  assert.equal(attempts, 4);
});

test('read-only census exposes the durable incident through the existing notifications callback', (t) => {
  const world = createWorld({ queue: [] });
  t.after(() => world.cleanup());
  const notifications = {};
  world.deps.onTopicSupplyIncident = (incident) => { notifications.topicSupplyIncident = incident; };
  const health = inspectTopicSupply({ target: 'staging', deps: world.deps });
  assert.equal(health.normal, 0);
  assert.equal(notifications.topicSupplyIncident.code, 'TOPIC_SUPPLY_LOW');
  assert.equal(notifications.topicSupplyIncident.shortfall, 16);
  assert.equal(world.generated.length, 0);
  assert.equal(world.sources.length, 0);
  Object.assign(world, supplyFixture());
  assert.equal(inspectTopicSupply({ target: 'staging', deps: world.deps }).normalLabel, '≥16');
  assert.equal(notifications.topicSupplyIncident, null, 'post-refill recovery clears the current run notification');
});

test('semantic dining/restaurant aliases count once and consumed aliases count zero', (t) => {
  const fixture = supplyFixture();
  const world = createWorld({ ...fixture, queue: ['Italian dining in Liberty Village', 'Italian restaurant guide in Liberty Village', 'Italian food in Liberty Village']
    .map((title, n) => topic(`alias-${n}`, title)) });
  t.after(() => world.cleanup());
  assert.equal(census(world).normal, 1);
  const consumed = evaluateTopicEligibility(world.queue[0], fixture).fingerprint;
  assert.equal(census(world, [consumed]).normal, 0);
});

test('a malformed queued alias cannot suppress or retire a qualified replacement', async () => {
  const fixture = supplyFixture();
  const malformed = topic('a-malformed', 'Italian dining in Liberty Village Toronto Toronto');
  const valid = topic('b-valid', fixture.queue[0].title);
  const result = await appendDiscoveredTopics({ version: 1, topics: [malformed] }, [{ ...valid, source: 'verified-directory' }], fixture);
  assert.equal(result.added.length, 1);
  const recheck = await appendDiscoveredTopics({ version: 1, topics: [malformed, valid] }, [], fixture);
  assert.equal(recheck.retired.some((row) => row.key === valid.key), false);
});

test('cadence census CLI failure records unavailable supply and returns control to the discovery owner', (t) => {
  const world = createWorld(supplyFixture());
  t.after(() => world.cleanup());
  const cli = world.deps.cli;
  world.deps.cli = (args, ...rest) => {
    if (args[0] === 'cadence' && args[1] === 'consumed') throw Object.assign(new Error('private fixture transport details'), { cliFailure: { reason: 'cli-operation' } });
    return cli(args, ...rest);
  };
  const health = inspectTopicSupply({ target: 'staging', deps: world.deps });
  assert.equal(health.complete, false);
  assert.equal(health.normalLabel, 'unavailable');
  const incident = JSON.parse(fs.readFileSync(path.join(world.stateRoot, 'topic-supply/staging/incident.json')));
  assert.equal(incident.code, 'TOPIC_SUPPLY_UNAVAILABLE');
  assert.equal(incident.normal, null);
  assert.doesNotMatch(JSON.stringify(world.logs), /private fixture transport details/);
});

test('an unavailable inventory export does not block the weekly blog flow', (t) => {
  const world = createWorld(supplyFixture());
  t.after(() => world.cleanup());
  const snapshot = world.deps.exportSnapshot;
  let exports = 0;
  world.deps.exportSnapshot = () => {
    if (++exports === 1) throw Object.assign(new Error('private fixture export details'), { cliFailure: { reason: 'cli-operation' } });
    return snapshot();
  };
  const result = runWeeklyBlog({ target: 'staging', slot: 'supply-census-outage', deps: world.deps });
  assert.equal(result.cadenceMet, true);
  assert.equal(world.generated.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(world.stateRoot, 'topic-supply/staging/incident.json'))).code, 'TOPIC_SUPPLY_UNAVAILABLE');
});

test('a corrupt incident file is replaced with unavailable evidence while the weekly blog continues', (t) => {
  const world = createWorld(supplyFixture());
  t.after(() => world.cleanup());
  const file = path.join(world.stateRoot, 'topic-supply/staging/incident.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{broken');
  const result = runWeeklyBlog({ target: 'staging', slot: 'supply-incident-corrupt', deps: world.deps });
  assert.equal(result.cadenceMet, true);
  assert.equal(world.generated.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(file)).code, 'TOPIC_SUPPLY_UNAVAILABLE');
});

test('an unwritable incident path reports unavailable persistence without blocking the weekly blog', (t) => {
  const fixture = supplyFixture();
  const world = createWorld({ ...fixture, queue: fixture.queue.slice(0, 7) });
  t.after(() => world.cleanup());
  fs.writeFileSync(path.join(world.stateRoot, 'topic-supply'), 'fixture path obstruction');
  assert.equal(runWeeklyBlog({ target: 'staging', slot: 'supply-incident-unwritable', deps: world.deps }).cadenceMet, true);
  assert.equal(world.generated.length, 2);
  assert.ok(world.logs.some((event) => event.event === 'topic-supply-incident-unavailable'));
  assert.equal(world.logs.find((event) => event.event === 'cadence-inventory').normalLabel, 'unavailable');
});

test('target shortfall at eight to fifteen never adds refill source runs; low-water permits a capped refill', (t) => {
  for (const count of [8, 9, 15]) {
    const fixture = supplyFixture();
    const world = createWorld({ ...fixture, queue: fixture.queue.slice(0, count) });
    t.after(() => world.cleanup());
    let discoveries = 0;
    world.deps.replenish = () => { discoveries++; };
    assert.equal(runWeeklyBlog({ target: 'staging', slot: `supply-cost-${count}`, deps: world.deps }).cadenceMet, true);
    assert.equal(discoveries, 0, `normal ${count} is above low-water even though the target is unmet`);
  }
  const fixture = supplyFixture();
  const world = createWorld({ ...fixture, queue: fixture.queue.slice(0, 9) });
  t.after(() => world.cleanup());
  let discoveries = 1; // The existing Monday discovery owns the regular run.
  world.deps.replenish = (week, input) => runInventoryRefill({ root: world.stateRoot, target: 'staging', week, input: topicSupplyInputIdentity(input), lookup: () => null,
    discover: () => { discoveries++; }, submit: () => ({ id: null, success: true }) });
  assert.equal(runWeeklyBlog({ target: 'staging', slot: 'supply-cost-wednesday', deps: world.deps }).cadenceMet, true);
  assert.equal(discoveries, 1);
  world.now = new Date('2026-10-04T16:00:00Z');
  assert.equal(runWeeklyBlog({ target: 'staging', slot: 'supply-cost-sunday', deps: world.deps }).cadenceMet, true);
  assert.equal(discoveries, 2, 'consuming two of nine makes seven and permits one low-water refill');
  runWeeklyBlog({ target: 'staging', slot: 'supply-cost-sunday-replay', deps: world.deps });
  assert.equal(discoveries, 2, 'the unchanged empty input cannot spend another discovery call');
});
