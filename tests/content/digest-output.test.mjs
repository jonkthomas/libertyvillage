import test from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/db.mjs';
import { readWeeklyOutput } from '../../ops/weekly-digest/lib/output-status.mjs';

// Authoritative evidence fixtures live only in a disposable LOCAL database.
async function published(db, { slug, kind = 'blog', category = 'guides', op = 'insert',
  smoke = 'passed', time = '2026-10-28T12:00:00Z', passed = true, overall = 8.5, state = 'published', live = true }) {
  const id = Number((await db.query(`insert into content.submissions(kind,target,actor,idempotency_key,request_sha256,state,smoke_passed_at)
    values($1,'test','fixture',$2,'sha',$3,$4) returning id`, [kind, slug, state, time])).rows[0].id);
  await db.query("insert into content.entries(dataset,key,position,head_rev) values('posts',$1,$2,1)", [slug, id]);
  await db.query(`insert into content.revisions(dataset,key,rev,payload,payload_sha256,source,actor,submission_id)
    values('posts',$1,1,$2::json,$3,'writer','fixture',$4)`, [slug, JSON.stringify({ slug, category }), 'a'.repeat(64), id]);
  if (live) await db.query("update content.entries set live_rev=1 where dataset='posts' and key=$1", [slug]);
  await db.query(`insert into content.submission_items(submission_id,dataset,key,op,published_rev,smoke)
    values($1,'posts',$2,$3,1,$4)`, [id, slug, op, smoke]);
  await db.query(`insert into content.gate_rounds(submission_id,round,candidate_digest,content_sha,overall,passed,blocking_count,decision)
    values($1,1,'digest',$2,$3,$4,0,'go')`, [id, 'b'.repeat(40), overall, passed]);
  return id;
}

test('weekly digest reads real gate/smoke/current-revision evidence with independent blog and news totals', async () => {
  const { db, close } = await testDb();
  try {
    await published(db, { slug: 'regular-blog' });
    await published(db, { slug: 'second-blog' });
    await published(db, { slug: 'standalone-news', kind: 'news', category: 'news' });
    await published(db, { slug: 'liberty-village-news-week-2026-w44', kind: 'roundup', category: 'news' });
    for (const item of [
      { slug: 'directory-update', kind: 'business' }, { slug: 'refresh', kind: 'seo', op: 'update' },
      { slug: 'failed-smoke', smoke: null }, { slug: 'not-live', live: false },
      { slug: 'mismatched-alias-rev' }, { slug: 'wrong-week', time: '2026-10-25T23:59:59Z' },
      { slug: 'next-week', time: '2026-11-02T00:00:00Z' }, { slug: 'gate-failed', passed: false },
      { slug: 'gate-low', overall: 7.9 }, { slug: 'unpublished', state: 'rejected' },
      { slug: 'blog-with-news-category', category: 'news' },
      { slug: 'liberty-village-news-week-2026-w43', kind: 'roundup', category: 'news' },
      { slug: 'news-not-smoked', kind: 'news', category: 'news', smoke: null },
      { slug: 'news-wrong-rev', kind: 'news', category: 'news' },
    ]) await published(db, item);
    const backfill = await published(db, { slug: 'historical-backfill' });
    await db.query("insert into content.cadence_slots(target,week_start_utc,lane,slot_number) values('test','2026-10-26','content',101)");
    await db.query(`insert into content.cadence_attempts(target,week_start_utc,lane,slot_number,ordinal,intent_fingerprint,topic_key,idempotency_key,source_pack_digest,submission_id)
      values('test','2026-10-26','content',101,1,'backfill','backfill','backfill','pack',$1)`, [backfill]);
    const output = await readWeeklyOutput(db, { target: 'test', weekStart: '2026-10-26', observe: async (slug) => ({
      rev: ['mismatched-alias-rev', 'news-wrong-rev'].includes(slug) ? 2 : 1, snapshotId: 'actual-alias-fixture',
    }) });
    assert.equal(output.contentCount, 2);
    assert.equal(output.newsCount, 2);
    assert.deepEqual(output.content.map((p) => p.slug).sort(), ['regular-blog', 'second-blog']);
    assert.deepEqual(output.news.map((p) => p.slug).sort(), ['liberty-village-news-week-2026-w44', 'standalone-news']);
    assert.ok([...output.content, ...output.news].every((p) => p.url === `https://libertyvillage.co/blog/${p.slug}`));
    await assert.rejects(readWeeklyOutput(db, { target: 'production', weekStart: '2026-10-26', observe: async () => null }), /binding refused/);
    await assert.rejects(readWeeklyOutput(db, { target: 'test', weekStart: '2026-10-26', observe: async () => { throw new Error('observer offline'); } }), /observer offline/);
  } finally { await close(); }
});
