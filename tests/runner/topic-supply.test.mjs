import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eligibleInventory, recordTopicSupplyIncident } from '../../ops/exedev-runner/runner.mjs';
import { evaluateTopicEligibility } from '../../scripts/automation/topic-queue.mjs';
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
