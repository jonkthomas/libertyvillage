// Disposable LOCAL Postgres + real content CLI/gate/deploy/smoke. Only the
// model verdict and hosted reader are local fixtures; no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../content/fixtures/agent-sdk-mock.mjs';
import { seededDb, publishDirect, localSite, tempJson, FAST_SMOKE } from '../content/fixtures/content-db.mjs';
import { appendDiscoveredTopics, topicKey, topicSupplyMetadata } from '../../scripts/automation/topic-queue.mjs';
import { exportContent } from '../../scripts/content/export.mjs';
import { getSubmission, readLive } from '../../scripts/content/store.mjs';
import { submitContent } from '../../scripts/content/submit.mjs';
const { gateContent } = await import('../../scripts/content/gate.mjs');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('retirement goes through submit/gate, publishes and smokes, survives fresh export and refuses unrelated update',
  { skip: !process.env.CONTENT_TEST_DATABASE_URL }, async (t) => {
    const handle = await seededDb();
    t.after(() => handle.close());
    const site = await localSite(handle.db);
    t.after(() => site.close());
    const scratch = path.join(ROOT, '.pi/scratch/topic-supply');
    fs.mkdirSync(scratch, { recursive: true });
    const checkout = fs.mkdtempSync(path.join(scratch, 'retirement-db-'));
    const rows = ['Italian dining in Liberty Village', 'Italian dining guide in Liberty Village'].map((title) => ({
      key: topicKey('blog', title, 'blog/auto-'), kind: 'blog', title, source: 'verified-directory', rationale: 'fixture duplicate',
      addedAt: '2026-12-02T00:00:00.000Z', branchPrefix: 'blog/auto-', attempts: 0,
    }));
    await publishDirect(handle.db, { idempotencyKey: 'seed:supply-duplicate', items: rows.map((payload) => ({ dataset: 'topic-queue', key: payload.key, payload })) });
    await exportContent(handle.db, { root: checkout });
    const queueFile = path.join(checkout, 'data/topic-queue.json');
    const queue = JSON.parse(fs.readFileSync(queueFile));
    const inventory = (await readLive(handle.db)).datasets;
    const result = await appendDiscoveredTopics(queue, [], { publishedPosts: inventory.posts.records, services: inventory.services.records, guides: inventory.topics.records });
    assert.ok(result.retired.some((row) => rows.some((original) => original.key === row.key)));
    fs.writeFileSync(queueFile, JSON.stringify(result.queue));
    const submitted = await submitContent(handle.db, { dir: checkout, kind: 'topic-discovery', idempotencyKey: 'supply-retirement', actor: 'test:supply' }, { checkout: ROOT });
    const id = submitted.result.submissionId;
    const receipt = await gateContent(handle.db, { submission: id, script: tempJson({ reviews: [{ overall: 9, findings: [] }] }, 'supply-pass.json'), actor: 'test:supply' },
      { env: site.env, deps: { smoke: FAST_SMOKE }, checkout: ROOT });
    assert.equal(receipt.exitCode, 0, JSON.stringify(receipt.result));
    assert.ok((await getSubmission(handle.db, id)).submission.smoke_passed_at);
    await exportContent(handle.db, { root: checkout });
    const fresh = JSON.parse(fs.readFileSync(queueFile));
    assert.equal(fresh.topics.length, queue.topics.length, 'retirement never deletes persisted records');
    for (const row of result.retired) assert.deepEqual(topicSupplyMetadata(fresh.topics.find((entry) => entry.key === row.key)), topicSupplyMetadata(row));
    fresh.topics[0].attempts++;
    fs.writeFileSync(queueFile, JSON.stringify(fresh));
    await assert.rejects(submitContent(handle.db, { dir: checkout, kind: 'topic-discovery', idempotencyKey: 'supply-forged-update', actor: 'test:supply' }, { checkout: ROOT }), /may not update topic-queue/);
    console.log(`LIVE local CLI/store: ${result.retired.length} retirement updates published + smoked; fresh export retains flags; unrelated mutation refused`);
  });
