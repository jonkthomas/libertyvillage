// Exercise real gate/store/propagation code with an in-memory DB adapter. No
// server, model calls, deploy hook or PostgreSQL is needed to resume a publish
// whose deploy and smoke have already succeeded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeAgent } from '../content/fixtures/agent-sdk-mock.mjs';
import { GATE_MODEL_FALLBACKS } from '../../scripts/automation/constants.mjs';
import { gateDiagnostic } from '../../ops/exedev-runner/runner.mjs';
const { gateContent } = await import('../../scripts/content/gate.mjs');

function publishedDb(verdict) {
  const submission = { id: 7, state: 'published', kind: 'manual', decision: 'go', repairs: 0,
    deploy_requested_at: new Date(), smoke_passed_at: new Date(), notified_at: null };
  const round = { round: 0, overall: '8.50', verdict, items: [] };
  const db = {
    tx: async (fn) => fn(db),
    query: async (sql, args) => {
      if (sql.startsWith('select * from content.submissions')) return { rows: [{ ...submission }] };
      if (sql.startsWith('select distinct on')) return { rows: [{ ...round }] };
      if (sql.startsWith('select * from content.submission_items') || sql.startsWith('select i.dataset')) return { rows: [] };
      if (sql.startsWith('update content.submissions set claim_token=$2')) {
        submission.claim_token = args[1]; submission.claimed_until = new Date(Date.now() + 60_000);
      } else if (sql.startsWith('update content.submissions set claim_token=null')) {
        submission.claim_token = null; submission.claimed_until = null;
      } else if (sql.startsWith('update content.submissions set notified_at=')) {
        submission.notified_at = new Date();
      } else throw new Error(`unexpected fixture query: ${sql}`);
      return { rows: [], rowCount: 1 };
    },
  };
  return db;
}

const env = { CONTENT_SITE_URL: 'https://site.example', SLACK_WEBHOOK_URL: 'https://slack.example/fixture' };

test('retired-primary and legacy verdicts are never inferred to be fallback judgments', async () => {
  for (const metadata of [{ judgedByFallback: false }, {}]) {
    const db = publishedDb({ model: 'moonshotai/kimi-k2-thinking', ...metadata });
    const out = await gateContent(db, { submission: 7, actor: 'test:receipt' }, { env, deps: { fetchImpl: async () => ({ ok: true }) } });
    assert.equal(out.exitCode, 0);
    assert.equal(out.result.model, 'moonshotai/kimi-k2-thinking');
    assert.equal(out.result.judgedByFallback, undefined);
    assert.equal(out.result.fallbackJudgeNotice, undefined);
  }
});

test('fallback provenance survives re-gate, while its notice is emitted only once', async () => {
  const db = publishedDb({ model: GATE_MODEL_FALLBACKS[0], judgedByFallback: true });
  let notices = 0;
  const runtime = { env, deps: { fetchImpl: async () => { notices++; return { ok: true }; } } };
  const first = await gateContent(db, { submission: 7, actor: 'test:receipt' }, runtime);
  assert.equal(first.exitCode, 0);
  assert.equal(first.result.judgedByFallback, true);
  assert.equal(first.result.fallbackJudgeNotice, true);
  const again = await gateContent(db, { submission: 7, actor: 'test:receipt' }, runtime);
  assert.equal(again.exitCode, 0);
  assert.equal(again.result.judgedByFallback, true);
  assert.equal(again.result.fallbackJudgeNotice, undefined);
  assert.equal(gateDiagnostic({ code: 0, stdout: JSON.stringify(first.result) }).fallbackJudgeNotice, true);
  assert.equal(gateDiagnostic({ code: 0, stdout: JSON.stringify(again.result) }).fallbackJudgeNotice, undefined);
  assert.equal(notices, 1);
  assert.equal(fakeAgent.calls.length, 0, 're-gate never calls a model');
});
