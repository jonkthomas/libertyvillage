// Read-only publication evidence. Blog credit stays owned by cadence's exact
// gate/smoke/current-revision predicate; sitemap lastmod never earns credit.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function readWeeklyOutput(db, { target, weekStart, observe }) {
  const { countCurrentWeek, weekStartUtc, roundupSlug } = await import('../../../scripts/content/cadence.mjs');
  if (target !== db.target || weekStartUtc(weekStart) !== weekStart || typeof observe !== 'function') throw new Error('output evidence binding refused');
  const blogs = await countCurrentWeek(db, { target, weekStart, observe });
  const rows = (await db.query(`select distinct on (i.key) i.key as slug,s.id as submission_id,
      i.published_rev,s.smoke_passed_at,s.kind
    from content.submissions s join content.submission_items i on i.submission_id=s.id
    join content.entries e on e.dataset=i.dataset and e.key=i.key and e.live_rev=i.published_rev
    join content.revisions r on r.dataset=i.dataset and r.key=i.key and r.rev=i.published_rev
    join lateral (select g.* from content.gate_rounds g where g.submission_id=s.id order by g.round desc limit 1) g on true
    where s.target=$1 and s.state='published' and s.smoke_passed_at is not null
      and (s.smoke_passed_at at time zone 'UTC') >= $2::timestamp
      and (s.smoke_passed_at at time zone 'UTC') < $2::timestamp + interval '7 days'
      and i.dataset='posts' and i.op='insert' and i.smoke='passed' and i.published_rev is not null
      and g.passed=true and g.overall>=8 and g.blocking_count=0 and r.payload->>'category'='news'
      and ((s.kind='news' and i.key !~ '^liberty-village-news-week-[0-9]{4}-w[0-9]{2}$')
        or (s.kind='roundup' and i.key=$3))
    order by i.key,s.id desc`, [target, weekStart, roundupSlug(weekStart)])).rows;
  const news = [];
  for (const item of rows) {
    const receipt = await observe(item.slug);
    if (receipt?.snapshotId && Number(receipt.rev) === Number(item.published_rev)) news.push({
      slug: item.slug, submissionId: Number(item.submission_id), publishedRev: item.published_rev,
      smokePassedAt: item.smoke_passed_at,
    });
  }
  const withUrl = (items) => items.map((item) => ({ ...item, url: `https://libertyvillage.co/blog/${encodeURIComponent(item.slug)}` }));
  return { target, weekStart, observer: 'available', contentCount: blogs.contentCount, newsCount: news.length,
    content: withUrl(blogs.content), news: withUrl(news) };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--week-start' || args[2] !== '--target') throw new Error('expected --week-start YYYY-MM-DD --target TARGET');
  const { openDb } = await import('../../../scripts/content/db.mjs');
  const { createAliasObserver } = await import('../../../scripts/content/cadence.mjs');
  const db = await openDb({ expectDb: process.env.CONTENT_DB_NAME });
  try {
    const target = args[3];
    if ((target === 'production') !== (process.env.CONTENT_SITE_URL === 'https://libertyvillage.co')) throw new Error('site URL target mismatch');
    const observe = await createAliasObserver({ siteUrl: process.env.CONTENT_SITE_URL, bypass: process.env.CONTENT_SITE_BYPASS });
    console.log(JSON.stringify(await readWeeklyOutput(db, { target, weekStart: args[1], observe })));
  } finally { await db.close(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error('weekly output evidence unavailable'); process.exitCode = 1; });
}
