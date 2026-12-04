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

const WITHDRAWAL_MESSAGES = [
  `${GATE_MODEL} is no longer available on OpenRouter: no provider serves this model anymore`,
  `${GATE_MODEL} is no longer available on OpenRouter`,
  `no provider serves this model anymore`,
];

// SDK 0.3.222 rewrites any HTTP 404 to this error, including access/routing
// failures for a model that is still listed. The wrapper alone is ambiguous.
const SDK_404 = `Claude Code returned an error result: There's an issue with the selected model (${GATE_MODEL}). It may not exist or you may not have access to it. Run --model to pick a different model.`;

for (const [index, message] of WITHDRAWAL_MESSAGES.entries()) {
  for (const channel of ['transport', 'sdkErrors']) {
    test(`withdrawal ${index}: ${channel} falls back when catalog transport fails`, async (t) => {
      globalThis.__lvFakeOpenRouterModels = null;
      t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
      queueAgent(channel === 'transport' ? new Error(message)
        : { type: 'result', subtype: 'error_during_execution', errors: [message] }, verdict(GATE_MODEL));
      const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
      assert.deepEqual(fakeAgent.calls.map((call) => call.options.model), [GATE_MODEL, GATE_MODEL_FALLBACKS[0]]);
      assert.equal(raw.model, GATE_MODEL_FALLBACKS[0]);
      assert.equal(raw.judgedByFallback, true);
      assert.equal(evaluateVerdict(raw, CONTENT_SHA).ok, true);
    });
  }
  test(`withdrawal ${index}: assistant prose alone never triggers fallback`, async () => {
    queueAgent({ type: 'result', subtype: 'success', is_error: true, result: message }, verdict(GATE_MODEL_FALLBACKS[0]));
    await assert.rejects(reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }), /agent failed closed/);
    assert.equal(fakeAgent.calls.length, 1);
  });
}

for (const channel of ['transport', 'sdkErrors']) {
  for (const catalog of ['listed', 'delisted', 'unreachable']) {
    test(`ambiguous SDK 404: ${channel} with fresh catalog ${catalog}`, async (t) => {
      t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
      const failure = new Error(SDK_404);
      // Preflight sees the primary listed. Only a fresh catalog read after
      // the actual failure can see the change and authorize a fallback.
      queueAgent(() => {
        globalThis.__lvFakeOpenRouterModels = catalog === 'unreachable' ? null
          : catalog === 'delisted' ? [...GATE_MODEL_FALLBACKS] : [...GATE_MODELS];
        if (channel === 'transport') throw failure;
        return { type: 'result', subtype: 'error_during_execution', errors: [SDK_404] };
      }, verdict(GATE_MODEL_FALLBACKS[0]));
      const review = () => reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
      if (catalog === 'delisted') {
        const raw = await review();
        assert.deepEqual(fakeAgent.calls.map((call) => call.options.model), [GATE_MODEL, GATE_MODEL_FALLBACKS[0]]);
        assert.equal(raw.judgedByFallback, true);
        assert.equal(evaluateVerdict(raw, CONTENT_SHA).ok, true);
      } else {
        await assert.rejects(review, (error) => channel === 'transport' ? error === failure : error.sdkErrors === SDK_404);
        assert.equal(fakeAgent.calls.length, 1, 'ambiguous access/routing failures must fail closed');
      }
    });
  }
}

test('ambiguous SDK wrapper is never direct proof of model unavailability', () => {
  assert.equal(isModelUnavailableError(new Error(SDK_404)), false);
});

test('ambiguous SDK wrapper in assistant prose never authorizes a fallback, even after delisting', async (t) => {
  t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
  queueAgent(() => {
    globalThis.__lvFakeOpenRouterModels = [...GATE_MODEL_FALLBACKS];
    return { type: 'result', subtype: 'success', is_error: true, result: SDK_404 };
  }, verdict(GATE_MODEL_FALLBACKS[0]));
  await assert.rejects(reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }),
    (error) => error.sdkErrors === '' && error.message.includes(SDK_404));
  assert.equal(fakeAgent.calls.length, 1);
});

test('ambiguous SDK 404 checks the actual failing fallback model against the fresh catalog', async (t) => {
  t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
  const failing = GATE_MODEL_FALLBACKS[0];
  queueAgent(new Error(`${GATE_MODEL} is no longer available on OpenRouter`), () => {
    globalThis.__lvFakeOpenRouterModels = GATE_MODELS.filter((model) => model !== failing);
    throw new Error(SDK_404.replaceAll(GATE_MODEL, failing));
  }, verdict(GATE_MODEL_FALLBACKS[1]));
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.deepEqual(fakeAgent.calls.map((call) => call.options.model), [...GATE_MODELS]);
  assert.equal(raw.model, GATE_MODEL_FALLBACKS[1]);
});

test('judging provenance is trusted metadata, never the assistant self-report', async () => {
  queueAgent({ ...verdict(GATE_MODEL), judgedByFallback: true });
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(raw.judgedByFallback, false);
  assert.equal(evaluateVerdict(raw, CONTENT_SHA).ok, true);
  assert.equal(evaluateVerdict({ ...raw, judgedByFallback: 'true' }, CONTENT_SHA).ok, false);
});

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
  assert.equal(raw.judgedByFallback, true);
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
  assert.equal(raw.judgedByFallback, true);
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

test('D1: assistant prose shaped like a transport error never triggers fallback', async () => {
  // A bare result whose text quotes "model not found" is untrusted judge
  // output, not SDK error text: the gate must fail closed on it, not fall
  // through to the next configured model.
  queueAgent({ type: 'result', subtype: 'success', result: 'I cannot comply: moonshotai/kimi-k3.1-pro is not a valid model ID.' });
  await assert.rejects(
    reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }),
    /agent failed closed: success: I cannot comply/,
  );
  assert.equal(fakeAgent.calls.length, 1);
  // The same error classified directly: message quotes the pattern, but the
  // trusted sdkErrors channel is empty, so it is not model-unavailable.
  const failClosed = Object.assign(new Error('agent failed closed: success: not a valid model'), { sdkErrors: '' });
  assert.equal(isModelUnavailableError(failClosed), false);
  const sdkReported = Object.assign(
    new Error('agent failed closed: error_during_execution: API Error: 404 no endpoints found for moonshotai/kimi-k3.1-pro'),
    { sdkErrors: 'API Error: 404 no endpoints found for moonshotai/kimi-k3.1-pro' },
  );
  assert.ok(isModelUnavailableError(sdkReported));
});

test('D1: SDK-reported error text in a result message still falls through in order', async () => {
  // A result message that carries the SDK's own errors array is trusted
  // transport text: the primary is unavailable and the fallback judges.
  queueAgent(
    { type: 'result', subtype: 'error_during_execution', errors: ['API Error: 404 no endpoints found for moonshotai/kimi-k3.1-pro'] },
    verdict(GATE_MODEL_FALLBACKS[0]),
  );
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(raw.model, GATE_MODEL_FALLBACKS[0]);
  assert.equal(fakeAgent.calls.length, 2);
});

test('D3: the verdict records the model actually called, not the judge\'s self-report', async () => {
  // Primary is unavailable; the fallback judges but self-reports the primary
  // model id. The verdict must record the fallback (who actually judged).
  queueAgent(
    new Error(`API Error: 400 ${GATE_MODEL} is not a valid model ID`),
    verdict(GATE_MODEL),
  );
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(raw.model, GATE_MODEL_FALLBACKS[0]);
  assert.ok(evaluateVerdict(raw, CONTENT_SHA).ok, 'overwritten provenance still satisfies the verdict contract');
});

test('catalog fetch failure fails open to the full ordered model list', async (t) => {
  globalThis.__lvFakeOpenRouterModels = null; // listedOpenRouterModels throws
  t.after(() => { globalThis.__lvFakeOpenRouterModels = undefined; });
  queueAgent(verdict(GATE_MODEL));
  const raw = await reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA });
  assert.equal(raw.model, GATE_MODEL); // primary judged: no reordering, no fallback
  assert.equal(fakeAgent.calls.length, 1);
});

test('403 and 429 never fall through to the next gate model', async () => {
  for (const message of ['API Error: 403 insufficient credits', 'API Error: 429 rate limit exceeded']) {
    queueAgent(new Error(message));
    await assert.rejects(
      reviewRows({ kind: 'news', lenses: ['Score the sample.'], document: DOCUMENT, contentSha: CONTENT_SHA }),
      new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    assert.equal(fakeAgent.calls.length, 1, `${message}: no retry against the fallback order`);
  }
});
