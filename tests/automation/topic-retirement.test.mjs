import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeAgent, queueAgent } from '../content/fixtures/agent-sdk-mock.mjs';
import { GATE_MODEL } from '../../scripts/automation/constants.mjs';
import { validatePullRequest, validateTopicQueueAppendOnly } from '../../scripts/automation/policy.mjs';
import { selectNextTopic } from '../../scripts/automation/recovery.mjs';
import { validTopicRetirement, withTopicSupplyMetadata } from '../../scripts/automation/topic-queue.mjs';
import { buildReviewDocument } from '../../scripts/content/review-document.mjs';
const { LENSES, reviewRows } = await import('../../scripts/automation/review-agent.mjs');

const original = { key: 'first', kind: 'blog', title: 'Italian dining in Liberty Village', source: 'verified-directory',
  rationale: 'Verified facts\nGrowth hints: {"score":2,"supply":{"origin":"directory-facts"}}', attempts: 0 };
const retired = withTopicSupplyMetadata(original, { retired: { at: '2026-12-02T00:00:00.000Z', reason: 'duplicate' } });
const appended = { ...original, key: 'second', title: 'Thai dining in Liberty Village' };
const validate = (topics, base = [original]) => validateTopicQueueAppendOnly({
  baseText: JSON.stringify({ version: 1, topics: base }), headText: JSON.stringify({ version: 1, topics }),
});

test('queue PR reader accepts retirement-only metadata and a new topic in the same batch', () => {
  assert.equal(validate([retired, appended]).ok, true);
  assert.equal(validate([retired]).ok, true);
  assert.equal(validate([retired, appended]).appended, 1);
  assert.equal(validTopicRetirement(original, retired), false, 'shape acceptance never replaces the content gate evidence check');
  const sha = 'a'.repeat(40);
  const result = validatePullRequest({ repository: 'owner/repo', kind: 'topic-discovery', expectedSha: sha,
    pr: { state: 'open', draft: false, user: { login: 'github-actions[bot]' }, labels: [],
      head: { sha, ref: 'auto/topic-discovery-123', repo: { full_name: 'owner/repo' } },
      base: { ref: 'staging', repo: { full_name: 'owner/repo' } } },
    files: ['data/topic-queue.json'], sources: { 'data/topic-queue.json': {
      baseText: JSON.stringify({ version: 1, topics: [original] }), headText: JSON.stringify({ version: 1, topics: [retired, appended] }),
    } } });
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('retirement exception still refuses every other existing-row mutation and marker rewrite', () => {
  for (const field of ['key', 'title', 'source', 'attempts']) {
    assert.equal(validate([{ ...retired, [field]: field === 'attempts' ? 1 : 'changed' }, appended]).ok, false, field);
  }
  for (const marker of [
    { at: 'invalid', reason: 'duplicate' }, { at: '2026-12-02T00:00:00.000Z', reason: 'unsupported' },
    { at: '2026-12-02T00:00:00.000Z', reason: 'duplicate', extra: true },
  ]) assert.equal(validate([withTopicSupplyMetadata(original, { retired: marker }), appended]).ok, false);
  assert.equal(validate([withTopicSupplyMetadata(original, { retired: { at: '2026-12-02T00:00:00.000Z', reason: 'duplicate' }, origin: 'changed' })]).ok, false);
  assert.equal(validate([{ ...retired, rationale: retired.rationale.replace('Verified facts', 'Rewritten facts') }]).ok, false);
  assert.equal(validate([original], [retired]).ok, false, 'retirement cannot be removed');
  const marked = withTopicSupplyMetadata(original, { retired: false });
  assert.equal(validate([withTopicSupplyMetadata(marked, { retired: { at: '2026-12-02T00:00:00.000Z', reason: 'duplicate' } })], [marked]).ok, false);
  assert.equal(validate([withTopicSupplyMetadata(retired, { retired: { at: '2026-12-03T00:00:00.000Z', reason: 'consumed' } })], [retired]).ok, false);
  assert.equal(validate([]).ok, false);
  assert.equal(validate([appended, retired]).ok, false, 'base prefix cannot be reordered');
});

test('the actual queue review prompt allows only the retirement exception and scopes quality to new topics', async () => {
  const { document, contentSha } = buildReviewDocument({ submissionId: 3, round: 0, kind: 'topic-discovery', target: 'test',
    items: [{ dataset: 'topic-queue', key: original.key, base: original, candidate: retired },
      { dataset: 'topic-queue', key: appended.key, base: null, candidate: appended }] });
  queueAgent({ overall: 9, findings: [], model: GATE_MODEL, commit_sha: contentSha });
  await reviewRows({ kind: 'topic-discovery', lenses: LENSES['topic-discovery'], document, contentSha });
  const prompt = fakeAgent.calls.at(-1).prompt;
  assert.match(prompt, /supply\.retired/);
  assert.match(prompt, /at.*reason/);
  assert.match(prompt, /duplicate.*consumed/);
  assert.match(prompt, /reject every other change to existing entries/);
  assert.match(prompt, /QUALITY lens:.*newly appended active topics/);
  assert.doesNotMatch(prompt, /must be an append-only/);
  console.log('LIVE queue review prompt: mixed retirement + admission uses the narrow exception; other base changes remain forbidden');
});

test('legacy topic selection skips persisted retirements without deleting the retained records', () => {
  const queue = { version: 1, topics: [retired, appended] };
  assert.equal(selectNextTopic(queue, { kind: 'blog', topics: {} }, new Date()).key, appended.key);
  assert.equal(selectNextTopic({ topics: [retired] }, { kind: 'blog', topics: {} }, new Date()), null);
  assert.equal(queue.topics.length, 2);
});
