import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildModel, lastCompletedIsoWeek, outputScoreboard, parseRun, slackMessage } from '../../ops/weekly-digest/lib/digest.mjs';
import { renderHtml } from '../../ops/weekly-digest/lib/render.mjs';
import { agentInput } from '../../ops/weekly-digest/lib/agent-input.mjs';
import { assertFreshDigest, isoWeekKey } from '../../ops/weekly-digest/lib/stage-receipts.mjs';
import { runAgentStage } from '../../ops/weekly-digest/agent/agent.mjs';
import { runPublisherStage } from '../../ops/weekly-digest/agent/publisher.mjs';

const now = '2026-11-02T14:00:00Z';
const publication = (slug) => ({ slug, url: `https://libertyvillage.co/blog/${slug}`, smokePassedAt: '2026-10-28T12:00:00Z', publishedRev: 1, submissionId: 1 });
const output = (blogs = 2, news = 0) => ({ target: 'production', weekStart: '2026-10-26', observer: 'available',
  contentCount: blogs, newsCount: news, content: Array.from({ length: blogs }, (_, i) => publication(`blog-${i}`)), news: Array.from({ length: news }, (_, i) => publication(`news-${i}`)) });
const model = (evidence = output()) => buildModel({ generatedAt: now,
  window: { from: '2026-10-26T14:00:00Z', to: now }, runs: [], output: evidence,
  posted: Array.from({ length: 5 }, (_, i) => ({ url: `https://libertyvillage.co/directory/refresh-${i}`, section: 'directory', lastmod: now })), queue: { held: false, timers: [] } });
const temp = (t) => {
  const root = path.resolve('.pi/scratch/digest-truth'); fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'stage-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
};

test('ISO-week headline counts exact publication evidence; sitemap and refreshes cannot pad blog quota', () => {
  assert.equal(slackMessage(model()).split('\n')[0], 'ISO week 44: blog 2/2, news 0');
  const one = model(output(1, 1));
  one.actions = Array.from({ length: 5 }, () => ({ action_kind: 'refresh' }));
  assert.equal(slackMessage(one).split('\n')[0], 'ISO week 44: blog 1/2, news 1');
  for (const rendered of [slackMessage(one), renderHtml(one)]) {
    assert.match(rendered, /https:\/\/libertyvillage.co\/blog\/blog-0/);
    assert.match(rendered, /https:\/\/libertyvillage.co\/blog\/news-0/);
  }
  for (const evidence of [null, { ...output(), observer: 'unavailable' }, { ...output(), weekStart: '2026-10-19' }, { ...output(), contentCount: 9 }]) {
    assert.equal(outputScoreboard(model(evidence)).line, 'ISO week 44: blog unknown/2, news unknown');
    assert.match(slackMessage(model(evidence)), /publication evidence could not be verified/);
  }
});

test('UTC publication week stays separate from Toronto delivery DST and ISO year boundary', () => {
  assert.deepEqual(lastCompletedIsoWeek('2027-01-04T13:00:00Z'), { weekStart: '2026-12-28', year: 2026, week: 53, isoWeek: '2026-W53' });
  for (const at of ['2026-11-02T08:00:00-05:00', '2026-10-26T08:00:00-04:00']) {
    const result = lastCompletedIsoWeek(at);
    assert.equal(result.weekStart, at.startsWith('2026-11') ? '2026-10-26' : '2026-10-19');
  }
  assert.equal(isoWeekKey('2027-01-01T00:00:00Z'), '2026-W53');
  assert.equal(isoWeekKey('2027-01-04T00:00:00Z'), '2027-W01');
});

test('healthy news no-posts retain all digest outcomes and held terminal runs reset liveness', () => {
  const runs = Array.from({ length: 17 }, (_, i) => parseRun(`news-production-${i}.jsonl`, [
    { at: '2026-10-28T10:00:00Z', event: 'start', job: 'news', target: 'production', slot: String(i) },
    { at: '2026-10-28T10:05:00Z', event: 'news-decision', status: 'no_eligible_candidate', published: 0 },
    { at: '2026-10-28T10:05:01Z', event: 'success', result: { noChanges: true } },
  ].map(JSON.stringify).join('\n')));
  assert.equal(runs.filter((r) => r.newsDecision.status === 'no_eligible_candidate').length, 17);
  const digest = buildModel({ generatedAt: now, window: { from: '2026-10-26T00:00:00Z', to: now }, runs, output: output() });
  assert.equal(digest.newsNoPost, 17);
  assert.match(slackMessage(digest), /Daily news: 17 healthy checks found no evidence-qualified story/);
  const held = parseRun('weekly-roundup-production-edition.jsonl', [
    { at: '2026-10-28T10:00:00Z', event: 'start', job: 'weekly-roundup', target: 'production', slot: 'edition' },
    { at: '2026-10-28T10:05:00Z', event: 'roundup-hold-alerted' },
    { at: '2026-10-28T10:05:01Z', event: 'success', result: { reason: 'roundup-hold' } },
  ].map(JSON.stringify).join('\n'));
  assert.equal(held.outcome, 'held');
  assert.equal(held.endedAt, '2026-10-28T10:05:01Z');
});

test('VM projection carries counts and canonical URLs without raw errors, private analytics or IDs', () => {
  const digest = model();
  digest.failures = [{ job: 'news', code: 'cli-timeout', reason: 'RAW_PRIVATE_ERROR customer@example.test', file: 'PRIVATE_LOG' }];
  digest.output.content[0].privateError = 'PRIVATE_ERROR';
  digest.gsc = { source: 'vm', topQueries: ['PRIVATE_QUERY'] };
  const safe = agentInput(digest), rendered = JSON.stringify(safe);
  assert.equal(safe.output.contentCount, 2);
  assert.equal(safe.failures[0].reason, 'cli-timeout');
  for (const value of ['RAW_PRIVATE_ERROR', 'PRIVATE_LOG', 'PRIVATE_ERROR', 'PRIVATE_QUERY', 'submissionId', 'publishedRev']) assert.ok(!rendered.includes(value), value);
  assert.deepEqual(agentInput(safe), safe);
  const longUrl = 'https://libertyvillage.co/blog/liberty-village-news-week-2026-w44';
  digest.output.content[0].url = longUrl;
  assert.equal(agentInput(digest).output.content[0].url, longUrl);
});

test('missing, future, stale and previous-execution-week producer input refuse before model or publisher', (t) => {
  for (const digest of [null, {}, { generatedAt: '2026-11-03T00:00:00Z' }, { generatedAt: '2026-10-31T00:00:00Z' }, { generatedAt: '2026-11-01T23:59:00Z' }]) {
    assert.throws(() => assertFreshDigest(digest, now));
    const home = temp(t); let calls = 0;
    assert.throws(() => runAgentStage({ digest, home, now, run: () => calls++ }));
    assert.throws(() => runPublisherStage({ digest, stateDir: home, now, run: () => calls++ }));
    assert.equal(calls, 0);
    const receipts = fs.readFileSync(path.join(home, 'receipts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(receipts.map((r) => [r.stage, r.status, r.slot]), [['agent', 'failure', '2026-W45'], ['publisher', 'failure', '2026-W45']]);
  }
});

test('agent/publisher terminal receipts reflect actual output and failures, never a started process', (t) => {
  const home = temp(t), digest = { generatedAt: now };
  runAgentStage({ digest, home, now, run: ({ outbox }) => {
    fs.mkdirSync(outbox, { recursive: true }); fs.writeFileSync(path.join(outbox, 'proposals.json'), '{"version":1,"actions":[]}');
  } });
  assert.deepEqual(runPublisherStage({ digest, stateDir: home, now, run: () => [] }), []);
  assert.throws(() => runAgentStage({ digest, home, now, run: () => { throw new Error('private model error'); } }));
  assert.throws(() => runPublisherStage({ digest, stateDir: home, now, run: () => { throw new Error('private publisher error'); } }));
  const raw = fs.readFileSync(path.join(home, 'receipts.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /private/);
  assert.deepEqual(raw.trim().split('\n').map((line) => JSON.parse(line).status), ['success', 'success', 'failure', 'failure']);
});
