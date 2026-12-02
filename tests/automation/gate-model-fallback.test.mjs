// Gate model fallback contract: a model-unavailable error from the primary
// falls through to the ordered fallback models, while a real verdict (and any
// other error) never falls through. Regression for the Nov 29 withdrawal of
// moonshotai/kimi-k2-thinking, which stalled publication behind a silent
// 'cli-operation' failure with no retained diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';

import { fakeAgent, queueAgent } from '../content/fixtures/agent-sdk-mock.mjs';
import { GATE_MODEL, GATE_MODEL_FALLBACKS, GATE_MODELS } from '../../scripts/automation/constants.mjs';

// review-agent reaches the agent SDK and the OpenRouter model catalog; both are
// redirected by agent-sdk-mock (static imports would link the real ones).
const { reviewRows, isModelUnavailableError, VERDICT_SCHEMA } = await import('../../scripts/automation/review-agent.mjs');
const { evaluateVerdict } = await import('../../scripts/automation/policy.mjs');

const CONTENT_SHA = 'a'.repeat(40);
const DOCUMENT = 'data/posts.json#sample\n{"title": "Liberty Village sample"}';

function verdict(model, overall = 9) {
  return { overall, findings: [], model, commit_sha: CONTENT_SHA };
}

test('fallback contract: model-unavailable from the primary falls through to the fallback model', async () => {
  queueAgent(new Error(`API Error: 400 ${GATE_MODEL} is not a valid model ID`), verdict(GATE_MODEL_FALLBACKS[0]));
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(fakeAgent.calls.length, 2);
  assert.equal(fakeAgent.calls[0].options.model, GATE_MODEL);
  assert.equal(fakeAgent.calls[1].options.model, GATE_MODEL_FALLBACKS[0]);
  // The prompt for the fallback attempt names the fallback model, so the
  // verdict's model field records who actually judged.
  assert.ok(fakeAgent.calls[1].prompt.includes(`Set model exactly ${GATE_MODEL_FALLBACKS[0]};`));
  assert.equal(raw.model, GATE_MODEL_FALLBACKS[0]);
  assert.equal(evaluateVerdict(raw, CONTENT_SHA).ok, true);
});

test('fallback contract: a real verdict from the primary never falls through', async () => {
  queueAgent(verdict(GATE_MODEL, 4));
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(fakeAgent.calls.length, 1);
  assert.equal(raw.model, GATE_MODEL);
  assert.equal(raw.overall, 4);
});

test('fallback contract: a non-model error never falls through', async () => {
  queueAgent(new Error('agent failed closed: error_during_execution: 500 provider capacity'));
  await assert.rejects(
    reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }),
    /agent failed closed: error_during_execution: 500 provider capacity/,
  );
  assert.equal(fakeAgent.calls.length, 1);
});

test('fallback contract: every configured model unavailable fails as gate-model-unavailable', async () => {
  const errors = GATE_MODELS.map((model) => new Error(`API Error: 404 no endpoints found for ${model}`));
  queueAgent(...errors);
  await assert.rejects(
    reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }),
    { code: 'GateModelUnavailable' },
  );
  assert.equal(fakeAgent.calls.length, GATE_MODELS.length);
});

test('preflight: a withdrawn primary warns and starts the order at the fallback', async (t) => {
  globalThis.__lvFakeOpenRouterModels = [...GATE_MODEL_FALLBACKS];
  t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
  queueAgent(verdict(GATE_MODEL_FALLBACKS[0]));
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(fakeAgent.calls.length, 1);
  assert.equal(fakeAgent.calls[0].options.model, GATE_MODEL_FALLBACKS[0]);
  assert.equal(raw.model, GATE_MODEL_FALLBACKS[0]);
});

test('preflight: no configured model listed fails before any paid call', async (t) => {
  globalThis.__lvFakeOpenRouterModels = ['some/other-model'];
  t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
  queueAgent();
  await assert.rejects(
    reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }),
    { code: 'GateModelUnavailable' },
  );
  assert.equal(fakeAgent.calls.length, 0);
});

test('verdict contract: every configured gate model is a valid verdict model', () => {
  assert.deepEqual(VERDICT_SCHEMA.properties.model.enum, [...GATE_MODELS]);
  for (const model of GATE_MODELS) {
    assert.equal(evaluateVerdict(verdict(model), CONTENT_SHA).ok, true);
  }
  assert.equal(evaluateVerdict(verdict('rogue/model-9'), CONTENT_SHA).ok, false);
  assert.ok(isModelUnavailableError(new Error('API Error: 400 moonshotai/x is not a valid model ID')));
  assert.ok(isModelUnavailableError(new Error('404: no endpoints found for moonshotai/x')));
  assert.equal(isModelUnavailableError(new Error('agent failed closed: error_during_execution')), false);
});
