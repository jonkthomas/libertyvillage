import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUTO_PUBLISH_CONFIG,
  collectRiskFlags,
  countAutoPublishesOnRunDate,
  evaluateAutoPublishEligibility,
  evaluatePublishReadyDraft,
  evaluateSourceQuality,
  prefilterAutoPublishCandidate,
  resolveAutoPublishImage,
} from '../../scripts/news-pilot/publish-gate.mjs';
import {
  appendPostToPostsJson,
  finalizeAutoPublishPost,
  parsePublishArgs,
  runPublish,
} from '../../scripts/news-pilot/publish.mjs';
import { createLocalImageExists, runDateIso, normalizeModelDraftPayload } from '../../scripts/news-pilot/draft-validate.mjs';
import { validateRecord } from '../../scripts/content/validate.mjs';
import { MODEL_PROVIDERS, parseModelJson } from '../../scripts/news-pilot/draft-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const NOW = Date.parse('2026-08-10T18:00:00.000Z');
const RUN_DATE = runDateIso(NOW);

function baseCandidate(overrides = {}) {
  return {
    id: 'cand-1',
    clusterId: 'c9001',
    title: 'City advances Liberty Village park design shortlist at 34 Hanna',
    snippet: 'Official update on the new park competition in Liberty Village.',
    url: 'https://www.toronto.ca/news/example',
    canonicalUrl: 'https://www.toronto.ca/news/example',
    urlUsable: true,
    clusterHasUsableUrl: true,
    sourceTier: 'official',
    publisherDomain: 'toronto.ca',
    coverageRelation: 'new',
    alreadyCovered: false,
    matchingSlug: null,
    isClusterRepresentative: true,
    score: {
      total: 0.82,
      breakdown: {
        localRelevance: 0.9,
        notability: 0.7,
        evidence: 0.85,
        freshness: 0.8,
      },
      riskFlags: [],
      concludedEvent: false,
      tier: 'auto-eligible',
      autoPublishEligible: true,
      reasons: ['test'],
    },
    ...overrides,
  };
}

function evidencePack(overrides = {}) {
  return {
    clusterId: 'c9001',
    title: 'City advances Liberty Village park design shortlist at 34 Hanna',
    coverageRelation: 'new',
    independentPublisherCount: 2,
    riskFlags: [],
    sources: [
      {
        url: 'https://www.toronto.ca/news/example',
        canonicalUrl: 'https://www.toronto.ca/news/example',
        publisherDomain: 'toronto.ca',
        publisher: 'City of Toronto',
        sourceTier: 'official',
        urlUsable: true,
        fetchOk: true,
        extractionSubstantive: true,
        passages: ['The City of Toronto shortlisted five design teams for 34 Hanna Avenue.'],
        bodyExcerpt: 'The City of Toronto shortlisted five design teams for 34 Hanna Avenue in Liberty Village.',
      },
      {
        url: 'https://urbantoronto.ca/news/example',
        canonicalUrl: 'https://urbantoronto.ca/news/example',
        publisherDomain: 'urbantoronto.ca',
        publisher: 'UrbanToronto',
        sourceTier: 'lead',
        urlUsable: true,
        fetchOk: true,
        extractionSubstantive: true,
        passages: ['Five teams advance in the Liberty Village park competition.'],
        bodyExcerpt: 'Five teams advance in the Liberty Village park competition.',
      },
    ],
    ...overrides,
  };
}

function samplePost(overrides = {}) {
  return {
    slug: 'city-advances-liberty-village-park-shortlist-2026',
    title: 'City advances Liberty Village park design shortlist',
    description: 'Toronto shortlisted design teams for a new park at 34 Hanna Avenue.',
    content:
      '## What happened\n\nThe City of Toronto shortlisted five design teams.\n\n## Why this matters in Liberty Village\n\nResidents near Hanna Avenue will get new open space.\n',
    publishedAt: RUN_DATE,
    updatedAt: RUN_DATE,
    category: 'news',
    tags: ['liberty village', 'park'],
    answerBlock: 'Toronto shortlisted five design teams for a new park at 34 Hanna Avenue in Liberty Village.',
    faqs: [{ question: 'Where is the park?', answer: '34 Hanna Avenue in Liberty Village.' }],
    keyTakeaways: ['Five design teams shortlisted', 'Site is 34 Hanna Avenue'],
    relatedServices: [],
    relatedTopics: [],
    relatedPosts: [],
    author: 'LibertyVillage.co',
    image: null,
    ...overrides,
  };
}

function makeTempRoot(withFallbackImage = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-news-publish-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public', 'images', 'og'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.news-pilot', 'runs', 't'), { recursive: true });
  const posts = [
    {
      slug: 'existing-post',
      title: 'Existing',
      description: 'd',
      content: 'c',
      publishedAt: '2026-01-01',
      updatedAt: '2026-01-01',
      category: 'lifestyle',
      tags: [],
      answerBlock: 'a',
      faqs: [],
      keyTakeaways: [],
      relatedServices: [],
      relatedTopics: [],
      relatedPosts: [],
      author: 'LibertyVillage.co',
      image: '/images/og/og-home.jpg',
    },
  ];
  fs.writeFileSync(
    path.join(dir, 'data', 'posts.json'),
    `${JSON.stringify(posts, null, 2)}\n`,
    'utf8',
  );
  if (withFallbackImage) {
    fs.writeFileSync(path.join(dir, 'public', 'images', 'og', 'og-home.jpg'), 'fake-image');
  }
  return dir;
}

test('parsePublishArgs reads dry-run and now', () => {
  const args = parsePublishArgs([
    '--run=foo',
    '--dry-run',
    '--now=2026-08-10T18:00:00.000Z',
  ]);
  assert.equal(args.run, 'foo');
  assert.equal(args.dryRun, true);
  assert.equal(args.now, '2026-08-10T18:00:00.000Z');
});

test('story with ANY risk flag is never auto-publish eligible', () => {
  for (const flag of AUTO_PUBLISH_CONFIG.blockedRiskFlags) {
    const candidate = baseCandidate({
      score: { ...baseCandidate().score, riskFlags: [flag], total: 0.95 },
    });
    const pre = prefilterAutoPublishCandidate(candidate, { nowMs: NOW, posts: [] });
    assert.equal(pre.ok, false, `expected block for ${flag}`);
    assert.equal(pre.code, 'risk_flags');

    const full = evaluateAutoPublishEligibility({
      candidate,
      evidencePack: evidencePack({ riskFlags: [flag] }),
      nowMs: NOW,
      posts: [],
    });
    assert.equal(full.ok, false, `expected full block for ${flag}`);
    assert.equal(full.code, 'risk_flags');
  }

  // Unknown future flag also blocks
  const unknown = prefilterAutoPublishCandidate(
    baseCandidate({ score: { ...baseCandidate().score, riskFlags: ['espionage'] } }),
    { nowMs: NOW, posts: [] },
  );
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'risk_flags');
  assert.deepEqual(collectRiskFlags(baseCandidate({ riskFlags: ['crime'] })), ['crime']);
});

test('single-lead-source story is never auto-publish eligible', () => {
  const pack = evidencePack({
    independentPublisherCount: 1,
    sources: [
      {
        url: 'https://torontolife.com/story',
        canonicalUrl: 'https://torontolife.com/story',
        publisherDomain: 'torontolife.com',
        publisher: 'Toronto Life',
        sourceTier: 'lead',
        urlUsable: true,
        fetchOk: true,
        extractionSubstantive: true,
        passages: ['A consequential development claim from one outlet only.'],
        bodyExcerpt: 'A consequential development claim from one outlet only.',
      },
    ],
  });
  const source = evaluateSourceQuality(pack);
  assert.equal(source.ok, false);
  assert.equal(source.code, 'insufficient_source_quality');

  const full = evaluateAutoPublishEligibility({
    candidate: baseCandidate({ sourceTier: 'lead', score: { ...baseCandidate().score, total: 0.9 } }),
    evidencePack: pack,
    nowMs: NOW,
    posts: [],
  });
  assert.equal(full.ok, false);
  assert.equal(full.code, 'insufficient_source_quality');
});

test('story without a real image is never auto-publish eligible', () => {
  const root = makeTempRoot(false);
  try {
    const imageExists = createLocalImageExists(root);
    const resolved = resolveAutoPublishImage(samplePost({ image: null }), {
      root,
      imageExists,
    });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.source, 'none');

    const ready = evaluatePublishReadyDraft({
      validation: { ok: true, failures: [], humanGates: [], publishReady: false },
      post: samplePost({ image: null }),
      root,
      nowMs: NOW,
      posts: [],
      imageExists,
    });
    assert.equal(ready.ok, false);
    assert.equal(ready.code, 'image_required');

    // Fabricated path must not count
    const fake = resolveAutoPublishImage(
      samplePost({ image: '/images/blog/totally-made-up-event.jpg' }),
      { root, imageExists },
    );
    assert.equal(fake.ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('neutral OG fallback satisfies image requirement without fabrication', () => {
  const root = makeTempRoot(true);
  try {
    const imageExists = createLocalImageExists(root);
    const resolved = resolveAutoPublishImage(samplePost({ image: null }), {
      root,
      imageExists,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.image, AUTO_PUBLISH_CONFIG.neutralFallbackImage);
    assert.equal(resolved.source, 'neutral_fallback');
    assert.ok(imageExists(resolved.image));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('one-per-day cap holds', () => {
  const posts = [
    {
      slug: 'auto-1',
      category: 'news',
      publishedAt: RUN_DATE,
      tags: [AUTO_PUBLISH_CONFIG.autoPublishTag],
    },
  ];
  assert.equal(countAutoPublishesOnRunDate(posts, NOW), 1);
  const pre = prefilterAutoPublishCandidate(baseCandidate(), { nowMs: NOW, posts });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'daily_cap');

  const ready = evaluatePublishReadyDraft({
    validation: { ok: true, failures: [], humanGates: [], publishReady: true },
    post: samplePost({ image: AUTO_PUBLISH_CONFIG.neutralFallbackImage }),
    root: ROOT,
    nowMs: NOW,
    posts,
    imageExists: () => true,
  });
  assert.equal(ready.ok, false);
  assert.equal(ready.code, 'daily_cap');
});

test('publishing appends exactly one valid post and never overwrites an existing slug', () => {
  const root = makeTempRoot(true);
  try {
    const post = finalizeAutoPublishPost(samplePost(), {
      image: AUTO_PUBLISH_CONFIG.neutralFallbackImage,
      nowMs: NOW,
      clusterId: 'c9001',
    });
    const first = appendPostToPostsJson(root, post);
    assert.equal(first.ok, true);
    assert.equal(first.before, 1);
    assert.equal(first.after, 2);

    const after = JSON.parse(fs.readFileSync(path.join(root, 'data', 'posts.json'), 'utf8'));
    assert.equal(after.length, 2);
    assert.equal(after[1].slug, post.slug);
    assert.equal(after[1].category, 'news');
    assert.ok(after[1].tags.includes(AUTO_PUBLISH_CONFIG.autoPublishTag));

    assert.throws(
      () => appendPostToPostsJson(root, post),
      (err) => err?.message?.includes('slug_exists') || err?.code === 'slug_exists',
    );

    const again = JSON.parse(fs.readFileSync(path.join(root, 'data', 'posts.json'), 'utf8'));
    assert.equal(again.length, 2, 'overwrite attempt must not change post count');
    assert.equal(again.filter((p) => p.slug === post.slug).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('zero qualifying stories exits successfully (0 published is success)', async () => {
  const root = makeTempRoot(true);
  const runDir = path.join(root, '.news-pilot', 'runs', 't');
  const weak = baseCandidate({
    independentPublisherCount: 1,
    sourceTier: 'lead',
    score: { ...baseCandidate().score, total: 0.5, tier: 'review', autoPublishEligible: false },
  });
  fs.writeFileSync(
    path.join(runDir, 'candidates.json'),
    JSON.stringify({ meta: { dryRun: true }, candidates: [weak], representatives: [weak.id] }, null, 2),
    'utf8',
  );
  const outDir = path.join(root, '.news-pilot', 'publish', 'out');
  const result = await runPublish(
    {
      run: runDir,
      out: outDir,
      root,
      now: '2026-08-10T18:00:00.000Z',
      dryRun: true,
      skipGenerate: true,
      vault: '/dev/null',
    },
    {
      env: {}, // Unit tests must never spend inherited source credentials.
      // Source quality is judged from the evidence pack, so building it is
      // expected. This lone lead-tier publisher must still fail that check.
      buildEvidencePack: async () => ({
        sources: [
          {
            url: 'https://example.com/a',
            publisherDomain: 'example.com',
            sourceTier: 'lead',
            substantive: true,
            passages: ['A single lead-tier report with no corroboration.'],
          },
        ],
        substantiveSources: 1,
        independentPublisherCount: 1,
        fetchFailures: 0,
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.published, 0);
  assert.equal(result.status, 'no_eligible_candidate');
  assert.ok(fs.existsSync(path.join(outDir, 'result.json')));
});

test('NEWS publisher requests low OpenRouter reasoning within the existing output cap', async (t) => {
  const root = makeTempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const provider = MODEL_PROVIDERS.find((entry) => entry.id === 'openrouter');
  const requests = [];
  const result = await runPublish({
    root,
    run: path.join(root, '.news-pilot/runs/t'),
    out: path.join(root, 'out'),
    now: new Date(NOW).toISOString(),
    dryRun: true,
    vault: '/dev/null',
  }, {
    env: {},
    log: { log() {}, error() {} },
    loadRunArtifact: () => ({ candidates: [baseCandidate()] }),
    buildEvidencePack: async () => evidencePack(),
    resolveModelProvider: async () => ({ ok: true, provider, apiKey: 'synthetic-test-key' }),
    modelFetchFn: async (url, { body }) => {
      requests.push({ url, body: JSON.parse(body) });
      return Response.json({ choices: [{ message: { content: '' } }] });
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(requests[0].body.model, 'z-ai/glm-5.3-flash');
  assert.equal(requests[0].body.max_tokens, 12_000);
  assert.deepEqual(requests[0].body.response_format, { type: 'json_object' });
  assert.deepEqual(requests[0].body.reasoning, { effort: 'low' });
  const prompt = JSON.parse(requests[0].body.messages.find((message) => message.role === 'user').content);
  const ctaContract = prompt.requiredStructure.frontmatterFields.exploreCta;
  assert.match(ctaContract, /optional/i);
  assert.match(ctaContract, /complete \{label, href, description\} object with nonempty strings/i);
  assert.match(ctaContract, /href must exactly equal a provided allowedInternalLinks href/i);
  assert.match(ctaContract, /existing detail page/i);
  assert.match(ctaContract, /root\/index destinations are forbidden/i);
  assert.match(ctaContract, /never invent a URL or slug/i);
  assert.match(ctaContract, /omit this field when composing the original draft if no relevant supported allowedInternalLinks destination exists/i);
  const ctaHint = prompt.outputJsonSchemaHint.post.exploreCta;
  assert.deepEqual(Object.keys(ctaHint).sort(), ['description', 'href', 'label']);
  assert.match(ctaHint.label, /nonempty string/i);
  assert.match(ctaHint.description, /nonempty string/i);
  assert.match(ctaHint.href, /exact provided allowedInternalLinks href for an existing detail page/i);
  assert.match(ctaHint.href, /omit entire optional exploreCta object.*original draft.*no relevant supported destination/i);
  assert.match(prompt.requiredStructure.frontmatterFields.image, /MUST be null/);
  assert.equal(result.status, 'validation_failed');
  assert.equal(result.error, 'empty_model_text');
  assert.equal(result.published, 0);
});

test('optional NEWS CTA preserves refusal gates and verified fallback through the real publisher', async (t) => {
  const cases = [
    { name: 'complete root CTA refuses before fallback', href: '/blog', code: 'validation_failed' },
    { name: 'unsafe CTA refuses before fallback', href: 'javascript:alert(1)', code: 'validation_failed' },
    { name: 'unknown detail CTA refuses before fallback', href: '/blog/unknown-post', code: 'validation_failed' },
    { name: 'exact supplied detail CTA reaches verified fallback', href: '/blog/existing-post' },
    { name: 'flat draft keeps review metadata out of the stored post', flat: true },
    { name: 'originally absent CTA with no suggestions reaches verified fallback' },
    { name: 'valid detail CTA without verified fallback refuses', href: '/blog/existing-post', fallback: false, code: 'image_required' },
    { name: 'absent CTA without verified fallback refuses', fallback: false, code: 'image_required' },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const root = makeTempRoot(scenario.fallback !== false);
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const postsFile = path.join(root, 'data/posts.json');
      if (scenario.href) {
        const posts = JSON.parse(fs.readFileSync(postsFile, 'utf8'));
        posts[0].title = 'Liberty Village park design';
        fs.writeFileSync(postsFile, JSON.stringify(posts));
      }
      const before = fs.readFileSync(postsFile, 'utf8');
      const candidate = baseCandidate();
      const run = path.join(root, '.news-pilot/runs/t');
      fs.writeFileSync(path.join(run, 'candidates.json'), JSON.stringify({ candidates: [candidate] }));
      const post = samplePost();
      if (scenario.href) {
        post.exploreCta = { label: 'Explore the park', href: scenario.href, description: 'Read about the park in Liberty Village.' };
      }
      const requests = [];
      const imageChecks = [];
      const imageExists = createLocalImageExists(root);
      let sourceCalls = 0;
      const out = path.join(root, 'out');
      const result = await runPublish({ root, run, out, now: new Date(NOW).toISOString(), dryRun: true, vault: '/dev/null' }, {
        env: {}, log: { log() {}, error() {} },
        fetchFn: async (url, options) => {
          assert.equal(url, candidate.canonicalUrl);
          assert.equal(options.guardPublicHttp, true);
          sourceCalls++;
          return { ok: true, status: 200, contentType: 'text/html', rawText: `<article>
            <h1>${candidate.title}</h1>
            <p>The City of Toronto shortlisted five design teams for a new park at 34 Hanna Avenue in Liberty Village.</p>
            <p>Residents near Hanna Avenue will get new open space. The park design competition advances with five shortlisted teams.</p>
          </article>` };
        },
        resolveModelProvider: async () => ({ ok: true, provider: MODEL_PROVIDERS.find((entry) => entry.id === 'openrouter'), apiKey: 'synthetic-test-key' }),
        modelFetchFn: async (url, { body }) => {
          assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
          requests.push(JSON.parse(body));
          return Response.json({ choices: [{ message: { content: JSON.stringify({
            ...(scenario.flat ? { ...post, citations: [], ungroundedRiskNotes: [] } : { post }),
            newsArticleStructuredData: { '@context': 'https://schema.org', '@type': 'NewsArticle', headline: post.title, datePublished: RUN_DATE, dateModified: RUN_DATE },
          }) } }] });
        },
        // Observe disk checks while retaining the actual local-image verifier.
        imageExists: (image) => { imageChecks.push(image); return imageExists(image); },
      });
      assert.equal(sourceCalls, 1);
      assert.equal(requests.length, 1, 'no model retry');
      assert.equal(requests[0].model, 'z-ai/glm-5.3-flash');
      assert.equal(requests[0].max_tokens, 12_000);
      assert.deepEqual(requests[0].reasoning, { effort: 'low' });
      const prompt = JSON.parse(requests[0].messages.find((message) => message.role === 'user').content);
      assert.deepEqual(prompt.allowedInternalLinks.map((link) => link.href), scenario.href ? ['/blog/existing-post'] : []);
      const read = (file) => JSON.parse(fs.readFileSync(path.join(out, file), 'utf8'));
      const validation = read('validation-report.json');
      assert.equal(result.published, 0);
      assert.equal(result.tregFallbackCalls, 0);
      assert.equal(fs.readFileSync(postsFile, 'utf8'), before, 'dry run preserves every fixture post');
      if (scenario.code) {
        assert.equal(result.status, 'not_publish_ready');
        assert.equal(result.ready.code, scenario.code);
        const draft = read('draft.json').post;
        assert.deepEqual(draft.exploreCta, post.exploreCta, 'no CTA stripping or rewriting');
        assert.equal(draft.image, null);
        assert.equal(fs.existsSync(path.join(out, 'final-validation-report.json')), false);
        assert.equal(fs.existsSync(path.join(out, 'post.json')), false);
        if (scenario.code === 'validation_failed') {
          assert.deepEqual(validation.failures.map((failure) => failure.code), ['explore_cta_invalid']);
          assert.deepEqual(imageChecks, [], 'invalid CTA stops before any fallback attempt');
        } else {
          assert.equal(validation.ok, true);
          assert.deepEqual(validation.failures, []);
          assert.ok(imageChecks.includes(AUTO_PUBLISH_CONFIG.neutralFallbackImage));
        }
      } else {
        assert.equal(validation.ok, true);
        assert.equal(validation.publishReady, false);
        assert.deepEqual(validation.humanGates.map((gate) => gate.code), ['image_required_for_publish']);
        assert.equal(result.status, 'dry_run_publish');
        assert.equal(result.wouldPublish, 1);
        assert.equal(result.imageSource, 'neutral_fallback');
        assert.equal(result.image, AUTO_PUBLISH_CONFIG.neutralFallbackImage);
        assert.ok(imageExists(result.image));
        const stored = read('post.json');
        assert.deepEqual(stored.exploreCta, post.exploreCta);
        const checked = validateRecord('posts', stored.slug, stored);
        assert.equal(checked.ok, true, JSON.stringify(checked.errors));
        const final = read('final-validation-report.json');
        assert.equal(final.ok, true);
        assert.equal(final.publishReady, true);
        assert.deepEqual(final.failures, []);
        assert.deepEqual(final.humanGates, []);
      }
    });
  }
});

test('corroboration rebuilds actual evidence and repeats the unchanged gates', async (t) => {
  for (const extracted of [false, true]) {
    const root = makeTempRoot(true);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const runDir = path.join(root, '.news-pilot/runs/t');
    const candidate = baseCandidate({ sourceTier: 'lead' });
    fs.writeFileSync(path.join(runDir, 'candidates.json'), JSON.stringify({ candidates: [candidate] }));
    let builds = 0;
    let searches = 0;
    const first = evidencePack();
    first.sources = [first.sources[1]];
    first.independentPublisherCount = 1;
    const result = await runPublish({ run: runDir, out: path.join(root, 'out'), root, now: '2026-08-10T18:00:00Z', dryRun: true, skipGenerate: true, vault: '/dev/null' }, {
      env: {}, log: { log() {} },
      findCorroboratingMembers: async () => { searches++; return [{ title: candidate.title, canonicalUrl: 'https://second.example/park', sourceTier: 'lead' }]; },
      buildEvidencePack: async ({ members }) => {
        builds++;
        if (builds === 1) return first;
        assert.equal(members.length, 2);
        const extra = { ...first.sources[0], url: 'https://second.example/park', canonicalUrl: 'https://second.example/park', publisherDomain: 'second.example', extractionSubstantive: extracted, fetchOk: extracted,
          bodyExcerpt: 'Our reporter visited the neighbourhood and spoke to the project manager about the park construction timeline. Neighbours described how they plan to use the paths once the work is complete. The team expects pedestrian access to improve after the new landscaping is finished.',
          passages: ['Our reporter visited the neighbourhood and spoke to the project manager about the park construction timeline.'] };
        return { ...first, sources: [...first.sources, extra], independentPublisherCount: extracted ? 2 : 1 };
      },
    });
    assert.equal(searches, 1); assert.equal(builds, 2);
    assert.equal(result.status, extracted ? 'eligible_skip_generate' : 'no_eligible_candidate');
    assert.equal(result.published, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'data/posts.json'), 'utf8')).length, 1);
  }
});

test('score below the sanity floor is rejected even if discovery auto-eligible', () => {
  const candidate = baseCandidate({
    score: {
      ...baseCandidate().score,
      total: 0.3, // below the coarse sanity floor an editor would never see
      tier: 'auto-eligible',
      autoPublishEligible: true,
    },
  });
  const pre = prefilterAutoPublishCandidate(candidate, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'score_below_bar');
});

test('a high-scoring permit record is blocked despite outscoring every real story', () => {
  const permit = baseCandidate({
    title: 'Development application 19 263260 STE 10 CD — 30 ORDNANCE ST',
    score: { ...baseCandidate().score, total: 0.836, tier: 'review' },
  });
  const pre = prefilterAutoPublishCandidate(permit, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'development_application');
});

test('a municipal landing page is blocked as a standing reference, not an event', () => {
  const municipal = baseCandidate({
    title: 'New Park at 34 Hanna Avenue',
    score: {
      ...baseCandidate().score,
      total: 0.49,
      municipalProjectLabels: ['municipal-facility-url', 'municipal-facility-title'],
    },
  });
  const pre = prefilterAutoPublishCandidate(municipal, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'municipal_page');
});

test('a video segment is blocked as a non-event', () => {
  const segment = baseCandidate({
    title: 'Around the 6ix - Liberty Village',
    score: { ...baseCandidate().score, total: 0.54, nonEventLabels: ['video-segment'] },
  });
  const pre = prefilterAutoPublishCandidate(segment, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'non_event');
});

test('a modest-scoring but well-corroborated real story clears the prefilter', () => {
  const parkCompetition = baseCandidate({
    title: 'Five Design Teams Shortlisted for Park Competition in Liberty Village',
    independentPublisherCount: 3,
    score: { ...baseCandidate().score, total: 0.544, tier: 'review', riskFlags: [] },
  });
  const pre = prefilterAutoPublishCandidate(parkCompetition, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, true, `expected pass, got ${pre.code}: ${(pre.reasons || []).join(' ')}`);
});

test('a follow-up carrying a new development stays publishable', () => {
  const followUp = baseCandidate({
    coverageRelation: 'follow-up',
    relatedPostSlug: 'ontario-line-construction-liberty-village-2026',
  });
  const pre = prefilterAutoPublishCandidate(followUp, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, true, `expected pass, got ${pre.code}`);
});

test('duplicate coverage is never auto-publish eligible', () => {
  const candidate = baseCandidate({
    coverageRelation: 'duplicate',
    alreadyCovered: true,
    matchingSlug: 'existing-post',
  });
  const pre = prefilterAutoPublishCandidate(candidate, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'coverage_blocked');
});

test('concluded time-bound events are never auto-publish eligible', () => {
  const candidate = baseCandidate({
    score: { ...baseCandidate().score, concludedEvent: true, total: 0.95 },
  });
  const pre = prefilterAutoPublishCandidate(candidate, { nowMs: NOW, posts: [] });
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'concluded_event');
});

test('official substantive source alone can satisfy source quality', () => {
  const pack = evidencePack({
    independentPublisherCount: 1,
    sources: [
      {
        url: 'https://www.toronto.ca/news/example',
        canonicalUrl: 'https://www.toronto.ca/news/example',
        publisherDomain: 'toronto.ca',
        publisher: 'City of Toronto',
        sourceTier: 'official',
        urlUsable: true,
        fetchOk: true,
        extractionSubstantive: true,
        passages: ['Official city notice.'],
        bodyExcerpt: 'Official city notice about Liberty Village.',
      },
    ],
  });
  const source = evaluateSourceQuality(pack);
  assert.equal(source.ok, true);
  assert.equal(source.code, 'official_or_primary');
});

test('dry-run append does not mutate posts.json', () => {
  const root = makeTempRoot(true);
  try {
    const before = fs.readFileSync(path.join(root, 'data', 'posts.json'), 'utf8');
    const post = finalizeAutoPublishPost(samplePost({ slug: 'dry-run-slug' }), {
      image: AUTO_PUBLISH_CONFIG.neutralFallbackImage,
      nowMs: NOW,
      clusterId: 'c1',
    });
    const result = appendPostToPostsJson(root, post, { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.after, 2);
    const after = fs.readFileSync(path.join(root, 'data', 'posts.json'), 'utf8');
    assert.equal(after, before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('homepage and news route degrade gracefully and list news posts', () => {
  const home = fs.readFileSync(path.join(ROOT, 'app/page.tsx'), 'utf8');
  const news = fs.readFileSync(path.join(ROOT, 'app/news/page.tsx'), 'utf8');
  const data = fs.readFileSync(path.join(ROOT, 'lib/data.ts'), 'utf8');

  assert.match(home, /getNewsPosts/);
  assert.match(home, /Latest News/);
  assert.match(home, /latestPosts\.length > 0/);
  assert.doesNotMatch(home, /No news yet/); // empty state = hide section, not empty box

  assert.match(news, /getNewsPosts/);
  assert.match(news, /No news posts yet/);
  assert.match(news, /href=\{`\/blog\/\$\{post\.slug\}`\}/);

  assert.match(data, /export function getNewsPosts/);
  assert.match(data, /export function selectNewsPosts/);

  // Pure selector behaviour without importing TS
  const posts = [
    { slug: 'a', category: 'news', publishedAt: '2026-08-01' },
    { slug: 'b', category: 'lifestyle', publishedAt: '2026-08-09' },
    { slug: 'c', category: 'news', publishedAt: '2026-08-09' },
  ];
  const selected = posts
    .filter((p) => p.category === 'news')
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  assert.deepEqual(
    selected.map((p) => p.slug),
    ['c', 'a'],
  );
});

test('score floor is a coarse sanity filter, not the gate', async () => {
  const scoreMod = await import('../../scripts/news-pilot/score.mjs');
  // The floor exists only so nothing an editor would never see can publish.
  // Eligibility is decided by the categorical conditions, because score.total
  // ranks a review queue and cannot express publish confidence: real stories
  // peak near 0.50 while raw permit rows reach 0.836.
  assert.equal(AUTO_PUBLISH_CONFIG.minScore, 0.39);
  assert.ok(AUTO_PUBLISH_CONFIG.minScore < scoreMod.SCORE_CONFIG.reviewMin);
  assert.ok(AUTO_PUBLISH_CONFIG.minScore < scoreMod.SCORE_CONFIG.autoEligibleMin);
});

test('November local stories reach evidence without admitting junk or human-only subjects', () => {
  for (const title of ['Grandma Loves You is opening in Liberty Village, first 210 sandwiches free', 'NRG Haus Social Wellness Space Opens', 'Toronto Hydro is responding to a power outage in Liberty Village', '12-Storey Office Plan Flips to 51-Storey Rental Proposal']) {
    const candidate = baseCandidate({ title, score: { total: 0.397, riskFlags: [] } });
    assert.equal(prefilterAutoPublishCandidate(candidate, { nowMs: NOW }).ok, true, title);
    assert.equal(evaluateSourceQuality({ sources: [] }).ok, false);
  }
  assert.equal(prefilterAutoPublishCandidate(baseCandidate({ score: { total: 0.38 } }), { nowMs: NOW }).code, 'score_below_bar');
  for (const flag of ['crime', 'legal', 'civic-controversy']) {
    assert.equal(prefilterAutoPublishCandidate(baseCandidate({ score: { total: 0.8, riskFlags: [flag] } }), { nowMs: NOW }).code, 'risk_flags');
  }
});

test('categorical rejects do not starve an eligible story behind the cap', async () => {
  const root = makeTempRoot();
  const run = path.join(root, '.news-pilot/runs/t');
  const rejects = Array.from({ length: 28 }, (_, i) => baseCandidate({ id: `r${i}`, clusterId: `r${i}`, applicationNumber: `26-${i}`, score: { total: 0.9 } }));
  const story = baseCandidate({ score: { total: 0.397, riskFlags: [] } });
  const result = await runPublish({ root, run, out: path.join(root, '.news-pilot/publish/t'), now: new Date(NOW).toISOString(), skipGenerate: true, dryRun: true }, {
    loadRunArtifact: () => ({ candidates: [...rejects, story] }),
    buildEvidencePack: async () => evidencePack(),
    log: { log() {}, error() {} }, env: {},
  });
  assert.equal(result.status, 'eligible_skip_generate');
  assert.equal(result.discovered, 29);
  assert.equal(result.evaluated, 1);
  assert.equal(result.categoricalRefused, 28);
  assert.equal(result.passedPrefilter, 1);
  assert.equal(result.passedEvidence, 1);
  assert.equal(result.tregFallbackCalls, 0);
});

test('news review metadata never travels inside the submitted post', () => {
  const post = { ...samplePost(), unknownField: 'still subject to validation' };
  const review = { newsArticleStructuredData: { '@type': 'NewsArticle' }, citations: [{ claim: 'test' }], ungroundedRiskNotes: ['review'] };
  const flat = { ...post, ...review };
  for (const payload of [flat, { post: flat }, { post, ...review }]) {
    assert.deepEqual(normalizeModelDraftPayload(payload), { ok: true, post, ...review });
  }
  assert.deepEqual(flat, { ...post, ...review });
});

test('escaped array delimiters still fail closed without repairing the article', () => {
  const result = parseModelJson(String.raw`{"tags":[\"news\", \"local\"]}`);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'json_parse_failed');
});
