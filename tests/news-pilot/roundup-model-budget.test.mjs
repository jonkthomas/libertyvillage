import test from 'node:test';
import assert from 'node:assert/strict';
import { reasonRoundupSignals, REASON_MAX_CALLS, REASON_MAX_TOKENS } from '../../scripts/news-pilot/roundup-reason.mjs';
import { writeRoundup, selectRoundupReviewer, WRITER_MAX_CALLS, WRITER_MAX_TOKENS } from '../../scripts/news-pilot/roundup-write.mjs';
import { MODEL_PROVIDERS } from '../../scripts/news-pilot/draft-model.mjs';

const resolved = (id) => ({ ok: true, provider: MODEL_PROVIDERS.find((provider) => provider.id === id), apiKey: 'fixture-only' });
const author = resolved('openrouter'), reviewer = resolved('deepseek');
const units = ['a', 'b', 'c'].map((id) => ({ identityKey: `occ:${id}`, verdict: 'core', itemType: 'event',
  subject: `Community event ${id}`, when: { kind: 'event', date: '2026-10-03' }, date: '2026-10-03',
  evidence: [], citations: [] }));
const draft = { intro: 'Three local events.', units: units.map((unit) => ({ unitId: unit.identityKey,
  heading: unit.subject, body: `${unit.subject} takes place in Liberty Village on October 3, 2026.` })) };

// Exercise the default generateDraftWithModel HTTP adapter. Only its HTTP
// transport is replaced; no live provider calls or credential resolution.
function transport(t, answer) {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(init.body);
    calls.push({ url, request });
    const value = answer(request, calls.length);
    return { ok: true, status: 200, text: async () => JSON.stringify({
      choices: [{ message: { content: JSON.stringify(value) } }], usage: { completion_tokens: 1 },
    }) };
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

test('default news HTTP writer path permits calls within fixed limits: 12000 writer, 7000 reviewers', async (t) => {
  const calls = transport(t, (request) => request.messages[0].content.includes('reviewer') ? { findings: [] } : draft);
  const result = await writeRoundup({ units }, { resolved: author, reviewer });
  assert.equal(result.modelCalls, 3);
  assert.equal(WRITER_MAX_CALLS, 6);
  assert.equal(WRITER_MAX_TOKENS, 12_000);
  assert.deepEqual(calls.map(({ request }) => request.max_tokens), [12_000, 7000, 7000]);
  assert.ok(calls[0].url.startsWith('https://openrouter.ai/'));
  assert.deepEqual(calls[0].request.reasoning, { effort: 'low' });
  assert.ok(calls.slice(1).every(({ request }) => request.reasoning === undefined));
});

test('OpenRouter reviewer probes and both reviews request low reasoning through the shared news adapter', async (t) => {
  const calls = transport(t, (request) => request.max_tokens === 256 ? { ok: true } :
    request.messages[0].content.includes('reviewer') ? { findings: [] } : draft);
  const selected = await selectRoundupReviewer({ author: reviewer, env: {},
    resolve: async (_env, { prefer }) => prefer === 'openrouter' ? author : { ok: false },
  });
  const result = await writeRoundup({ units }, { resolved: reviewer, reviewer: selected });
  assert.equal(result.modelCalls, 3);
  assert.deepEqual(calls.map(({ request }) => request.max_tokens), [256, 12_000, 7000, 7000]);
  assert.equal(calls.filter(({ url }) => url.startsWith('https://openrouter.ai/')).length, 3);
  for (const { url, request } of calls) {
    assert.deepEqual(request.reasoning, url.startsWith('https://openrouter.ai/') ? { effort: 'low' } : undefined);
  }
});

test('default writer transport permits six calls then refuses a seventh before HTTP', async (t) => {
  const fact = { findings: [{ unitId: units[0].identityKey, sentence: 'fixture sentence', problem: 'unsupported', fix: 'remove' }] };
  const risk = { findings: [{ unitId: units[0].identityKey, problem: 'tone', fix: 'neutral wording' }] };
  const responses = [{ intro: 'invalid', units: [] }, draft, draft, fact, draft, risk];
  const calls = transport(t, (_request, n) => { assert.ok(n <= 6, 'seventh HTTP call forbidden'); return responses[n - 1]; });
  let lintCalls = 0;
  await assert.rejects(writeRoundup({ units }, { resolved: author, reviewer, businesses: [],
    lintPostFn: () => ++lintCalls === 1 ? { ok: false, findings: [{ rule: 'fixture', detail: 'body: fixture' }] } : { ok: true },
  }), /roundup_writer_failed:writer-budget/);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls.map(({ request }) => request.max_tokens), [12_000, 12_000, 12_000, 7000, 12_000, 7000]);
});

test('default reason transport shares six existing 9000-token calls across batches; extra signals get no call', async (t) => {
  const calls = transport(t, () => ({ forms: [] }));
  const signals = Array.from({ length: 35 }, (_, i) => ({ signalId: `s${i}`, sourceId: 'rv2-lv-bia-events',
    url: 'https://official.example/events', records: [{ recordId: `r${i}`, text: 'Fixture event.' }] }));
  const result = await reasonRoundupSignals(signals, { resolved: author,
    now: '2026-09-29T15:00:00Z', env: { ROUNDUP_MAX_CALLS: '100', ROUNDUP_MAX_TOKENS: '999999' } });
  assert.equal(REASON_MAX_CALLS, 6);
  assert.equal(REASON_MAX_TOKENS, 9000);
  assert.equal(result.modelCalls, 6);
  assert.equal(calls.length, 6);
  assert.ok(calls.every(({ request }) => request.max_tokens === 9000));
  assert.ok(calls.every(({ request }) => request.reasoning?.effort === 'low'));
  assert.equal(result.excluded.filter((item) => item.reason === 'reason-budget').length, 5);
});

test('reasoning timeout on the sixth call cannot retry into a seventh HTTP request', async (t) => {
  const calls = transport(t, (_request, n) => {
    if (n === 6) throw Object.assign(new Error('fixture timeout'), { name: 'AbortError' });
    return { forms: [] };
  });
  const signals = Array.from({ length: 30 }, (_, i) => ({ signalId: `s${i}`, sourceId: 'rv2-lv-bia-events',
    url: 'https://official.example/events', records: [{ recordId: `r${i}`, text: 'Fixture event.' }] }));
  const result = await reasonRoundupSignals(signals, { resolved: author, now: '2026-09-29T15:00:00Z' });
  assert.equal(calls.length, 6);
  assert.equal(result.modelCalls, 6);
  assert.equal(result.technicalFailure, true);
  const failed = result.excluded.filter((item) => item.reason === 'reason-failed');
  assert.equal(failed.length, 5);
  assert.ok(failed.every((item) => item.modelFailure === 'timeout_after_180000ms'));
  assert.ok(calls.every(({ request }) => request.max_tokens === 9000));
});

test('private-person regeneration uses the 12000-token author cap and fits the six-call ceiling', async (t) => {
  const refusedId = units[1].identityKey;
  const safeDraft = { ...draft, units: draft.units.filter((unit) => unit.unitId !== refusedId) };
  const privateFinding = { findings: [{ unitId: refusedId, person: 'Fixture Resident', problem: 'private-individual' }] };
  const responses = [draft, { findings: [] }, privateFinding, safeDraft, { findings: [] }, { findings: [] }];
  const calls = transport(t, (_request, n) => responses[n - 1]);
  const result = await writeRoundup({ units }, { resolved: author, reviewer });
  assert.deepEqual(result.refused, [refusedId]);
  assert.deepEqual(result.draft.units.map((unit) => unit.unitId), [units[0].identityKey, units[2].identityKey]);
  assert.equal(result.modelCalls, 6);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls.map(({ request }) => request.max_tokens), [12_000, 7000, 7000, 12_000, 7000, 7000]);
  const regenerated = JSON.parse(calls[3].request.messages[1].content);
  assert.deepEqual(regenerated.units.map((unit) => unit.unitId), [units[0].identityKey, units[2].identityKey]);
});

test('risk revision uses the 12000-token author cap within the shared writer ceiling', async (t) => {
  const risk = { findings: [{ unitId: units[0].identityKey, problem: 'tone', fix: 'neutral wording' }] };
  const responses = [draft, { findings: [] }, risk, draft];
  const calls = transport(t, (_request, n) => responses[n - 1]);
  const result = await writeRoundup({ units }, { resolved: author, reviewer });
  assert.equal(result.modelCalls, 4);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(({ request }) => request.max_tokens), [12_000, 7000, 7000, 12_000]);
  assert.match(calls[3].request.messages[0].content, /^Revise only flagged sentences; preserve surviving IDs/);
});

test('ARK remains code-blocked for author, reasoner, explicit critic and reviewer selection', async (t) => {
  const calls = transport(t, () => { throw new Error('blocked provider must not reach HTTP'); });
  const ark = resolved('byteplus-ark');
  await assert.rejects(reasonRoundupSignals([{ signalId: 's1' }], { resolved: ark }), /paid-provider-disabled/);
  await assert.rejects(writeRoundup({ units }, { resolved: ark, reviewer }), /paid-provider-disabled/);
  await assert.rejects(writeRoundup({ units }, { resolved: author, reviewer: ark }), /paid-provider-disabled/);
  await assert.rejects(selectRoundupReviewer({ author, env: { ROUNDUP_REVIEW_PROVIDER: 'byteplus-ark' },
    resolve: async (_env, { prefer }) => prefer === 'byteplus-ark' ? ark : { ok: false },
  }), /independent_reviewer_unavailable/);
  assert.equal(calls.length, 0);
});
