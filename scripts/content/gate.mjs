// `content gate` (§4.6). Round decision (g4) and the --script seam.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { candidateDigest, registry } from './canonical.mjs';
import { MEDIA_PATH_PATTERN, trackedBlob } from './images.mjs';
import {
  addRepairRound, ClaimError, claimSubmission, ConflictError, getSubmission, publishSubmission, recordRound,
  rejectSubmission, releaseClaim, renewClaim, StateError, markPrepared, closeHeld,
} from './store.mjs';
import { buildReviewDocument, blobSha1 } from './review-document.mjs';
import { lensesFor } from './lenses.mjs';
import { makeRowRepairValidator } from './repair-adapter.mjs';
import { describeRowContract } from './repair-rules.mjs';
import { actorFor, blogDraftBindingErrors, checkKindPolicy, KIND_RULES, liveContext, policyDeps, recheckImages, sourceRefFor } from './submit.mjs';
import { notifyFailure, propagate } from './deploy.mjs';
import { formatGateError, postSlack } from './notify.mjs';
import { lintPost, resolveLintMode } from '../blog-lint.mjs';
import { voiceBlocking } from '../lib/lv-voice-lint.mjs';
import { trimEvidence } from '../automation/news-preflight.mjs';

import { BLOCKING_SEVERITIES, GATE_MODEL, MAX_REPAIRS } from '../automation/constants.mjs';
import { evaluateVerdict } from '../automation/policy.mjs';
import { preflightDecision } from '../automation/preflight.mjs';
import { buildRecordRepairPlan } from '../automation/record-repair.mjs';
import { evaluateRepairProgress } from '../automation/recovery.mjs';
import { cutFindingPaths } from './review-document.mjs';
import { fileOf } from './repair-rules.mjs';
import { buildSourcePack, canonicalJson, verifySourcePack } from '../automation/blog-source-pack.mjs';
import { BLOG_SOURCE_PACK_MAX_AGE_MS, submitContent } from './submit.mjs';
import { checkTopicGroundability } from '../automation/topic-queue.mjs';

// Approval binds the policy actually executed, including the review prompt/lenses.
export function heldPolicyIdentity() {
  const files = ['./gate.mjs', './submit.mjs', './validate.mjs', './lenses.mjs', './review-document.mjs', './images.mjs', './canonical.mjs', './repair-adapter.mjs', './repair-rules.mjs',
    '../blog-lint.mjs', '../lib/lv-voice-lint.mjs', '../lib/referenced-businesses.mjs', '../automation/blog-source-pack.mjs', '../automation/topic-queue.mjs',
    '../automation/policy.mjs', '../automation/preflight.mjs', '../automation/record-rules.mjs', '../automation/record-repair.mjs', '../automation/recovery.mjs',
    '../automation/review-agent.mjs', '../automation/constants.mjs'];
  return createHash('sha256').update(files.map((file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n'))
    .update(JSON.stringify({ lintMode: resolveLintMode(process.env), voiceBlocking: voiceBlocking(process.env) })).digest('hex');
}

async function heldImages(db, items, checkout, target) {
  const images = {};
  for (const item of items) for (const field of registry[item.dataset].imageFields) {
    const image = item.payload[field];
    if (!image) continue;
    if (image.startsWith('/media/')) {
      const asset = (await db.query('select sha256,bytes from content.assets where path=$1 for share', [image])).rows[0];
      if (!asset || createHash('sha256').update(asset.bytes).digest('hex') !== asset.sha256) throw new StateError('held image changed');
      images[image] = asset.sha256;
    } else {
      const blob = trackedBlob(checkout, sourceRefFor(target), `public${image}`);
      if (!blob) throw new StateError('held image missing');
      images[image] = blob;
    }
  }
  return images;
}

export async function prepareContent(db, opts, runtime = {}) {
  if (opts.now) throw new StateError('held clock is runner-owned');
  if (opts.kind && opts.kind !== 'blog') throw new StateError('held work requires blog kind');
  let id = opts.submission && Number(opts.submission);
  if (!id) {
    const submitted = await submitContent(db, { ...opts, kind: 'blog', hold: {
      releaseAt: new Date(opts.releaseAt).toISOString(), weekStart: opts.weekStart,
      slotNumber: Number(opts.slotNumber), token: opts.token,
    } }, { env: runtime.env, clock: runtime.deps?.clock, checkout: runtime.checkout });
    id = submitted.result.submissionId;
    runtime.deps?.onPhase?.('held:inserted');
    if (!id) return submitted;
  }
  return gateContent(db, { ...opts, submission: id }, { ...runtime, mode: 'prepare' });
}

export async function releaseContent(db, opts, runtime = {}) {
  if (opts.now) throw new StateError('held clock is runner-owned');
  return gateContent(db, opts, { ...runtime, mode: 'release' });
}

// Recapture first-party evidence from current LOCAL/target DB records. Capture
// time changes; immutable attempt/source identity does not. Never extend the TTL.
async function validateHeld(db, submission, candidates, { checkout, now, release }) {
  const live = await liveContext(db);
  try {
    const original = submission.context?.sourcePack?.pack;
    if (!original || createHash('sha256').update(canonicalJson(original)).digest('hex') !== submission.context.sourcePack.sha256) throw new StateError('held original source changed');
    const ground = checkTopicGroundability({ title: original?.topic, kind: 'blog', businesses: live.live.businesses,
      livePosts: live.live.posts, services: live.live.services, guides: live.live.topics });
    if (!ground.ok) throw new StateError(`held intent no longer eligible: ${ground.reason}`);
    const fresh = release ? buildSourcePack({ topic: original?.topic, reserve: original?.reserve,
      businesses: live.live.businesses, posts: live.live.posts, services: live.live.services, topics: live.live.topics,
      images: original?.internal?.images, now }).pack : original;
    if (!fresh || fresh.fingerprint !== original?.fingerprint) throw new StateError('held source changed');
    const inventory = Object.fromEntries([['posts', 'postSlugs'], ['services', 'serviceSlugs'], ['topics', 'topicSlugs']]
      .map(([name, field]) => [name, fresh.internal[field].map((slug) => ({ slug }))]));
    const verified = verifySourcePack(fresh, { businesses: live.live.businesses, ...inventory, now, maxAgeMs: BLOG_SOURCE_PACK_MAX_AGE_MS });
    const scheduled = release ? now : new Date(submission.release_at);
    const policy = checkKindPolicy({ kind: 'blog', items: candidates, ctx: { ...submission.context, now: scheduled.toISOString() }, live: live.live,
      deps: policyDeps({ kind: 'blog', context: { root: live.root }, checkout }) });
    const errors = [...verified.errors, ...policy.errors,
      ...candidates.flatMap((item) => blogDraftBindingErrors(item.payload, fresh, { live: live.live, now: scheduled, checkImage: false, requireRealDate: true })),
      ...await recheckImages({ db, kind: 'blog', items: candidates, checkout, sourceRef: sourceRefFor(submission.target) })];
    const images = await heldImages(db, candidates, checkout, submission.target);
    if (release && canonicalJson(images) !== canonicalJson(submission.prepared_identity?.images)) errors.push('held image changed');
    if (errors.length) throw new StateError(`held revalidation failed: ${errors.slice(0, 5).join('; ')}`);
    return { images, sourceFingerprint: fresh.fingerprint, capturedAt: fresh.generatedAt,
      sourceSha256: createHash('sha256').update(canonicalJson(fresh)).digest('hex') };
  } finally { live.cleanup(); }
}

// Automated kinds map to themselves; operator `manual` edits use the seo policy;
// Refresh has the same review/repair limits as blog, with one dataset file.
export const POLICY_KIND = Object.freeze({
  business: 'business', blog: 'blog', 'blog-live': 'blog-live', news: 'news', roundup: 'roundup',
  'topic-discovery': 'topic-discovery', seo: 'seo', manual: 'seo', refresh: 'refresh',
});

export const TERMINAL_DECISIONS = Object.freeze(['validation', 'lint', 'unrepairable', 'exhausted', 'not-converging', 'block']);

// gate_rounds.overall is numeric(4,2): PostgreSQL rounds the decimal text half away
// from zero (7.255 -> 7.26), which binary toFixed does not (7.255 -> "7.25"). The gate
// persists and compares this exact value so a resumed round, whose prior rounds come
// back from the DB, judges convergence on the same numbers as an uninterrupted run.
export function toNumeric2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  // String() is the shortest round-trip decimal, the same text pg sends to the server.
  const shortest = String(Math.abs(value));
  const text = shortest.includes('e') ? Math.abs(value).toFixed(20) : shortest;
  const [whole, fraction = ''] = text.split('.');
  let hundredths = BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
  if ((fraction[2] ?? '0') >= '5') hundredths += 1n;
  const rounded = Number(hundredths) / 100;
  return value < 0 && rounded !== 0 ? -rounded : rounded;
}

export const blockingCountOf = (verdict) => (Array.isArray(verdict?.findings) ? verdict.findings : [])
  .filter((finding) => BLOCKING_SEVERITIES.includes(finding?.severity)).length;

// g4. priorRounds are the persisted gate_rounds rows (round, overall, blocking_count)
// before round n; the CURRENT round is appended before convergence is judged,
// because evaluateRepairProgress compares only the last two rounds it is given.
export function decideRound({ kind, verdict, contentSha, repairs, round, priorRounds = [], datasets }) {
  const policyKind = POLICY_KIND[kind];
  if (!policyKind) throw new Error(`no gate policy for kind ${kind}`);
  const cut = cutFindingPaths(verdict);
  const changedFiles = [...new Set(datasets.map(fileOf))].sort();
  const preflight = preflightDecision({
    verdict: cut, contentSha, attempts: repairs, maxRepairs: MAX_REPAIRS, kind: policyKind, changedFiles,
  });
  const blockingCount = blockingCountOf(verdict);
  const evaluated = evaluateVerdict(verdict, contentSha);
  let progress = null;
  let decision;
  if (preflight === 'repair' && round >= 1) {
    progress = evaluateRepairProgress({
      history: [
        ...priorRounds.map((prior) => ({ attempt: prior.round, overall: Number(prior.overall), blockingCount: prior.blocking_count })),
        { attempt: round, overall: toNumeric2(verdict.overall), blockingCount },
      ],
    });
    if (progress.decision === 'abandon') decision = 'not-converging';
  }
  if (!decision) {
    if (preflight === 'go') decision = 'go';
    else if (preflight === 'repair') decision = 'repair';
    else if (preflight === 'unrepairable') decision = 'unrepairable';
    else decision = repairs === MAX_REPAIRS ? 'exhausted' : 'block';
  }
  return {
    decision, preflight, progress, blockingCount, changedFiles,
    // Pass/fail stays on the raw verdict (7.996 never passes an 8 bar); only the
    // persisted/compared score is the numeric(4,2) value.
    passed: evaluated.ok && evaluated.passed,
    overall: toNumeric2(verdict?.overall),
  };
}

// --script seam: {"reviews":[{overall,findings}],"fixes":[{files,reason}]}; review i
// answers round i, fix j answers the j-th fixer call (= submissions.repairs).
// Refused unless the bound database is lv_staging or lv_test_*.
export function assertScriptAllowed(dbName) {
  if (!(dbName === 'lv_staging' || /^lv_test_/.test(String(dbName)))) {
    const error = new Error(`--script is refused on database ${dbName}`);
    error.code = 'script-refused';
    throw error;
  }
}

export function loadScript(file, { dbName }) {
  assertScriptAllowed(dbName);
  const script = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!script || typeof script !== 'object' || !Array.isArray(script.reviews)) throw new Error('gate script requires a reviews array');
  if (script.fixes !== undefined && !Array.isArray(script.fixes)) throw new Error('gate script fixes must be an array');
  return { reviews: script.reviews, fixes: script.fixes || [] };
}

// model/commit_sha are filled with GATE_MODEL and the real contentSha; the result
// still goes through evaluateVerdict and every deterministic check.
export function scriptedVerdict(script, round, contentSha) {
  const review = script.reviews[round];
  if (!review) throw new Error(`gate script has no review for round ${round}`);
  return { overall: review.overall, findings: review.findings ?? [], model: GATE_MODEL, commit_sha: contentSha };
}

export function scriptedFix(script, index) {
  const fix = script.fixes[index];
  if (!fix) throw new Error(`gate script has no fix for fixer call ${index}`);
  return buildRecordRepairPlan({ files: fix.files, reason: fix.reason });
}

// Fixer payload: one entry per candidate file with its round-n records.
export function fixerPayload(items) {
  const byFile = new Map();
  for (const item of [...items].sort((a, b) => (a.dataset === b.dataset ? (a.key < b.key ? -1 : 1) : (a.dataset < b.dataset ? -1 : 1)))) {
    const file = fileOf(item.dataset);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(item.payload);
  }
  return [...byFile.entries()].map(([file, records]) => ({ file, records }));
}

// ---------------------------------------------------------------------------
// gateContent: g0-g8 driven only by DB state; every mutation carries the claim.
// ---------------------------------------------------------------------------
const GROUNDED = Object.freeze(['blog', 'blog-live', 'news', 'roundup', 'refresh']);

// Verified blog source-pack facts stored by trusted submit (submissions.context),
// re-bounded here; a scratch sidecar never reaches the gate.
export function blogPackEvidence(context) {
  const pack = context?.sourcePack;
  if (!pack || !Array.isArray(pack.sources)) return null;
  const clip = (value, max) => String(value ?? '').slice(0, max);
  const rows = (list) => (Array.isArray(list) ? list : []).slice(0, 12).map((claim) => ({ field: clip(claim?.field, 40), verbatim: clip(claim?.verbatim, 600) }));
  return {
    sourcePack: {
      fingerprint: clip(pack.fingerprint, 64), topic: clip(pack.topic, 300), reserve: pack.reserve === true,
      sources: pack.sources.slice(0, 12).map((source) => ({ id: clip(source?.id, 200), name: clip(source?.name, 200), claims: rows(source?.claims), premiseClaims: rows(source?.premiseClaims) })),
    },
  };
}

// Every round and every repair must stay bound to the verified pack stored at submit.
// Fail closed: a blog that claims a pack (sourcePack facts or a cadence key) but has
// no stored full pack cannot be checked, so it is refused rather than skipped.
function packBindingErrors(kind, context, items, live, idempotencyKey, releaseAt) {
  if (kind !== 'blog') return [];
  const posts = items.filter((item) => item.dataset === 'posts');
  const pack = context?.sourcePack?.pack;
  if (!pack) {
    if (!context?.sourcePack && !String(idempotencyKey ?? '').startsWith('cadence:')) return [];
    return posts.map((item) => `data/posts.json: ${item.key}: blog draft is not bound to its source pack: missing-stored-pack`);
  }
  return posts.flatMap((item) => blogDraftBindingErrors(item.payload, pack, { live, now: new Date(releaseAt ?? Date.now()), checkImage: false, requireRealDate: Boolean(releaseAt) }).map((error) => `data/posts.json: ${item.key}: ${error}`));
}

// Roundup v2 gate/fixer evidence (docs/specs/weekly-roundup-v2.md §9.4): the
// bounded per-unit projection submit stored at T_submit, never live re-fetches.
// Temporal checks use temporalValidationNow, as before.
export function roundupEvidence(context) {
  const units = (list) => (Array.isArray(list) ? list : []).slice(0, 20).map((unit) => ({
    identity: unit?.identityKey, label: unit?.label, verdict: unit?.verdict, itemType: unit?.itemType,
    date: unit?.date, endDate: unit?.endDate, startTime: unit?.startTime, endTime: unit?.endTime,
    members: unit?.members,
    citations: (Array.isArray(unit?.citations) ? unit.citations : []).map((citation) => ({ url: citation?.url, publisher: citation?.publisher, recordId: citation?.recordId, tier: citation?.tier })),
    evidence: (Array.isArray(unit?.evidence) ? unit.evidence : []).map((entry) => ({
      url: entry?.url, recordId: entry?.recordId, tier: entry?.tier, typed: entry?.typed,
      subject_quote: entry?.subject_quote, place_quote: entry?.place_quote, date_quote: entry?.date_quote,
    })),
  }));
  return {
    pipeline: context.pipeline ?? null, submittedAt: context.temporalValidationNow ?? context.now, planningNow: context.now,
    isoWeek: context.isoWeek, weekStartUtc: context.weekStartUtc, counts: context.counts ?? null,
    units: units(context.units), stillInEffect: units(context.stillInEffect),
  };
}

function withPackReferences(references, evidence, businesses) {
  const ids = new Set((evidence?.sourcePack?.sources ?? []).map((source) => source.id));
  if (!ids.size) return references;
  const seen = new Set(references.map((record) => record?.slug));
  const cited = (businesses ?? []).filter((record) => ids.has(record?.slug) && !seen.has(record.slug)).slice(0, 12);
  return [...references, ...cited];
}
const DECISION_STATE = { validation: 'rejected', lint: 'rejected', unrepairable: 'blocked', exhausted: 'blocked', 'not-converging': 'blocked', block: 'blocked' };

export async function roundVector(db, id, round) {
  return (await db.query(`select i.dataset,i.key,i.rev,i.payload_sha256,r.payload from content.round_items i
    join content.revisions r using(dataset,key,rev) where i.submission_id=$1 and i.round=$2 order by i.dataset,i.key`, [id, round])).rows;
}

export async function basePayloads(db, items) {
  const out = new Map();
  for (const item of items) {
    if (item.expected_live_rev == null) continue;
    const row = (await db.query('select payload from content.revisions where dataset=$1 and key=$2 and rev=$3', [item.dataset, item.key, item.expected_live_rev])).rows[0];
    out.set(`${item.dataset}\t${item.key}`, row?.payload ?? null);
  }
  return out;
}

function listing(checkout, dir) {
  try { return fs.readdirSync(path.join(checkout, dir)); } catch { return []; }
}

// docs/specs/neon-gate-candidate-media-inventory.md: the distinct /media paths the
// current round vector's registry image fields reference, kept only when the exact
// content.assets row's stored bytes hash to its sha256, match byte_size, and the
// path's <sha16> is that digest's prefix. Which submission stored the row is
// irrelevant; candidate strings alone never qualify. Order: vector (dataset,key), field.
// Returns the verified paths and the referenced ones that failed verification.
export async function currentSubmissionMediaPaths(db, candidates) {
  const referenced = [];
  for (const item of candidates) {
    for (const field of registry[item.dataset]?.imageFields || []) {
      const value = item.payload?.[field];
      if (typeof value === 'string' && MEDIA_PATH_PATTERN.test(value) && !referenced.includes(value)) referenced.push(value);
    }
  }
  const verified = [];
  for (const mediaPath of referenced) {
    const row = (await db.query('select sha256,byte_size,bytes from content.assets where path=$1', [mediaPath])).rows[0];
    if (!row || !Buffer.isBuffer(row.bytes)) continue;
    const digest = createHash('sha256').update(row.bytes).digest('hex');
    if (digest !== row.sha256 || row.bytes.length !== Number(row.byte_size)) continue;
    if (mediaPath.split('/')[2] !== digest.slice(0, 16)) continue;
    verified.push(mediaPath);
  }
  return { verified, rejected: referenced.filter((mediaPath) => !verified.includes(mediaPath)) };
}

// Grounded kinds: bounded link/asset inventory — verified current-submission media,
// then live media, then checkout listings. A path the current vector references but
// that failed verification is withheld from the live source too, so it cannot come
// back in as "verified" just because a published record also uses it.
function inventoryFromLive(agent, live, checkout, { verified, rejected }) {
  return agent.inventoryFromData({
    services: live.live.services, topics: live.live.topics, posts: live.live.posts,
    blogImages: listing(checkout, 'public/images/blog'), neighborhoodImages: listing(checkout, 'public/images/neighborhood'),
    ogImages: listing(checkout, 'public/images/og'),
    images: live.mediaPaths.filter((mediaPath) => !rejected.includes(mediaPath)), currentImages: verified,
  });
}

// #182: the 900 s claim must outlive a slow review or fixer call (four fixer attempts
// ran 24 min). The SAME token is renewed once before `work` starts — the claim may be
// nearly spent by the deterministic checks, live context and media evidence before
// it — and then serially while `work` is pending: the next renewal is scheduled only
// after the previous one settles. The timer is stopped and any in-flight renewal
// drained before this returns, so no renewal can race a later write or the final
// releaseClaim. A renewal failure (lost lease, network), up front or periodic, rejects
// at once with that error, marked so the fixer's catch rethrows it instead of counting
// a fixer failure; it wins over the work's own outcome. The work itself is not aborted.
export const HEARTBEAT_MS = 300_000;
const leaseFailures = new WeakSet();
export const isLeaseFailure = (error) => typeof error === 'object' && error !== null && leaseFailures.has(error);
const leaseFailure = (error) => {
  const failure = typeof error === 'object' && error !== null ? error : new Error('claim renewal failed');
  leaseFailures.add(failure);
  return failure;
};

export async function withHeartbeat(work, { renew, intervalMs = HEARTBEAT_MS }) {
  try {
    await renew();
  } catch (error) {
    throw leaseFailure(error);
  }
  let timer = null;
  let inflight = null;
  let stopped = false;
  let failure = null;
  let signalFailure;
  const failed = new Promise((_, reject) => { signalFailure = reject; });
  failed.catch(() => {});
  const schedule = () => { if (!stopped) timer = setTimeout(beat, intervalMs); };
  function beat() {
    timer = null;
    inflight = Promise.resolve().then(renew).then(schedule, (error) => {
      stopped = true;
      failure = leaseFailure(error);
      signalFailure(failure);
    });
  }
  schedule();
  const pending = Promise.resolve().then(work);
  pending.catch(() => {});
  let outcome;
  try {
    outcome = { value: await Promise.race([pending, failed]) };
  } catch (error) {
    outcome = { error };
  }
  stopped = true;
  if (timer) clearTimeout(timer);
  await inflight;
  if (failure) throw failure;
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

// review-agent pulls in the agent SDK; load it only when the gate really runs.
const loadReviewAgent = () => import('../automation/review-agent.mjs');

// opts: {submission, script, actor, owner}; runtime: {env, deps:{review, fix, fetchImpl, now, wait,
// onPhase, smoke, renewClaim, heartbeatMs}, checkout}. Returns {result, exitCode}.
export async function gateContent(db, opts, { env = process.env, deps = {}, checkout = process.cwd(), mode = 'gate' } = {}) {
  const id = Number(opts.submission);
  if (!Number.isInteger(id) || id <= 0) throw new Error('--submission required');
  const actor = actorFor(opts, env);
  const owner = opts.owner && opts.owner !== true ? opts.owner : actor;
  const script = opts.script && opts.script !== true ? loadScript(opts.script, { dbName: db.dbName }) : null;
  const onPhase = deps.onPhase ?? (() => {});
  const slack = (text) => postSlack({ webhookUrl: env.SLACK_WEBHOOK_URL, text, fetchImpl: deps.fetchImpl ?? globalThis.fetch });
  const rt = { slack, onPhase };
  const initial = (await getSubmission(db, id)).submission;
  if (initial.target !== db.target) throw new StateError('target mismatch');
  const now = new Date((deps.clock ?? Date.now)());
  if (['preparing', 'prepared'].includes(initial.state) && new Date(initial.release_at).toISOString().slice(0, 10) < now.toISOString().slice(0, 10)) {
    return { result: await closeHeld(db, { submissionId: id, target: db.target, actor, reason: 'held-expired' }), exitCode: 2 };
  }
  if (['preparing', 'prepared'].includes(initial.state) && mode === 'gate') throw new StateError('held submission requires prepare/release');
  if (mode !== 'gate' && !initial.held_binding) throw new StateError('held submission required');
  if (mode === 'release' && initial.state === 'preparing') throw new StateError('held submission not prepared');
  rt.mode = mode;
  rt.cadenceToken = opts.token;
  rt.policyIdentity = heldPolicyIdentity();

  let token;
  try {
    ({ token } = await claimSubmission(db, id, { owner }));
  } catch (error) {
    if (error instanceof ClaimError) return { result: { submissionId: id, error: 'claimed' }, exitCode: 1 };
    throw error;
  }
  try {
    return await drive({ db, id, token, actor, script, env, deps, checkout, rt });
  } catch (error) {
    if (!(error instanceof ClaimError)) {
      const reason = error?.name === 'TimeoutError' ? 'timeout' : error instanceof StateError ? 'state-error' : 'operational-error';
      try { await slack(formatGateError({ id, reason })); }
      catch { /* Preserve the original gate error and exit 1 when Slack is down. */ }
    }
    throw error;
  } finally {
    await releaseClaim(db, id, token).catch(() => {});
  }
}

async function drive({ db, id, token, actor, script, env, deps, checkout, rt }) {
  const agent = await loadReviewAgent();
  const review = deps.review ?? agent.reviewRows;
  const fix = deps.fix ?? agent.planRecordRepair;
  const inventoryFor = async (live, candidates) => inventoryFromLive(agent, live, checkout, await currentSubmissionMediaPaths(db, candidates));
  const renew = deps.renewClaim ?? renewClaim;
  const leased = (work) => withHeartbeat(work, { renew: () => renew(db, id, token), intervalMs: deps.heartbeatMs });
  let fixerFailures = 0;
  const closed = ({ submission, rounds }, extra = {}) => {
    const last = rounds.at(-1);
    return {
      submissionId: id, state: submission.state, decision: submission.decision,
      overall: last?.overall == null ? null : Number(last.overall), repairs: submission.repairs,
      model: typeof last?.verdict?.model === 'string' ? last.verdict.model : null,
      message: [
        ...(Array.isArray(last?.lint?.errors) ? last.lint.errors : []),
        ...(Array.isArray(last?.verdict?.findings) ? last.verdict.findings.filter((finding) => BLOCKING_SEVERITIES.includes(finding.severity)).map((finding) => finding.note) : []),
      ].filter((value) => typeof value === 'string').slice(0, 5).join('; ').slice(0, 2048) || submission.decision,
      ...extra,
    };
  };

  for (;;) {
    let state = await getSubmission(db, id);
    const { submission } = state;
    if (submission.state === 'published') return publishTail({ db, id, token, actor, env, deps, previouslyNotified: Boolean(submission.notified_at) });
    if (submission.state === 'prepared') {
      if (rt.mode === 'prepare') return { result: { submissionId: id, state: 'prepared', releaseAt: submission.release_at }, exitCode: 0 };
      if (rt.mode !== 'release') throw new StateError('held release required');
      rt.onPhase('held:pre-commit');
      await publishSubmission(db, id, token, { heldRelease: { token: rt.cadenceToken, clock: deps.clock, policyIdentity: rt.policyIdentity,
        validate: async (client, locked, vector, now) => {
          const txDb = { ...db, query: (sql, params) => client.query(sql, params), tx: (fn) => fn(client) };
          const current = await getSubmission(txDb, id);
          const candidates = current.rounds.find((round) => round.round === locked.round).items.map((item) => ({ ...item, op: 'insert' }));
          if (candidateDigest(vector) !== locked.prepared_identity.candidateDigest) throw new StateError('held candidate changed');
          return { ...await validateHeld(txDb, locked, candidates, { checkout, now, release: true }),
            policyIdentity: rt.policyIdentity, candidateDigest: locked.prepared_identity.candidateDigest };
        } } });
      rt.onPhase('publishSubmission');
      continue;
    }
    if (['rejected', 'blocked', 'error', 'compensated'].includes(submission.state)) {
      const notified = submission.notified_at ? true : await notifyFailure(db, { submission, rounds: state.rounds, token, rt });
      return { result: closed(state, { notified }), exitCode: submission.state === 'error' ? 1 : 2 };
    }
    const n = submission.round;
    const recorded = state.rounds.find((round) => round.round === n);
    let decision = recorded?.decision;
    // recordRound closes terminal decisions atomically, so an open round cannot hold one.
    if (decision && TERMINAL_DECISIONS.includes(decision)) return { result: closed(state, { error: 'corrupt' }), exitCode: 1 };
    const vector = await roundVector(db, id, n);
    const opOf = new Map(state.items.map((item) => [`${item.dataset}\t${item.key}`, item.op]));
    const candidates = vector.map((row) => ({ dataset: row.dataset, key: row.key, op: opOf.get(`${row.dataset}\t${row.key}`), payload: row.payload }));
    const kind = submission.kind;
    const context = submission.context ?? {};
    const live = await liveContext(db);
    try {
      const grounded = GROUNDED.includes(kind);
      if (!decision) {
        // g1 deterministic
        const policy = checkKindPolicy({ kind, items: candidates, ctx: context, live: live.live, deps: policyDeps({ kind, context: { root: live.root }, checkout }) });
        const imageErrors = await recheckImages({ db, kind, items: candidates, checkout, sourceRef: sourceRefFor(submission.target) });
        const errors = [...policy.errors, ...imageErrors, ...packBindingErrors(kind, context, candidates, live.live, submission.idempotency_key, submission.release_at)];
        // g2 document
        const bases = await basePayloads(db, state.items);
        let doc;
        try {
          doc = buildReviewDocument({
            submissionId: id, round: n, kind, target: submission.target,
            items: candidates.map((item) => ({ dataset: item.dataset, key: item.key, base: bases.get(`${item.dataset}\t${item.key}`) ?? null, candidate: item.payload })),
          });
        } catch (error) {
          errors.push(error.message);
          doc = { document: '', contentSha: blobSha1('') };
        }
        const digest = candidateDigest(vector);
        if (errors.length) {
          const failed = policy.decision === 'lint' && errors.length === policy.errors.length ? 'lint' : 'validation';
          await recordRound(db, id, token, {
            round: n, contentSha: doc.contentSha, candidateDigest: digest, verdict: null, overall: null, passed: false,
            blockingCount: 0, lint: { errors, ...(policy.refusalDetail ? { refusalDetail: policy.refusalDetail } : {}) }, decision: failed, scripted: Boolean(script),
          });
          rt.onPhase('recordRound:terminal');
          continue;
        }
        // g3 review
        const lenses = lensesFor(kind, candidates[0].dataset);
        const references = grounded ? agent.selectReferenceRecords(doc.document, live.live.businesses ?? []) : [];
        const inventory = grounded ? await inventoryFor(live, candidates) : null;
        const evidence = kind === 'news' ? trimEvidence(context.evidence)
          : kind === 'roundup' ? roundupEvidence(context) : kind === 'blog' ? blogPackEvidence(context) : null;
        rt.onPhase(`review:${n}`);
        const verdict = script
          ? scriptedVerdict(script, n, doc.contentSha)
          : await leased(() => review({ kind, lenses, document: doc.document, contentSha: doc.contentSha, references, inventory, evidence }));
        // g4 decision, persisted once
        const decided = decideRound({
          kind, verdict, contentSha: doc.contentSha, repairs: submission.repairs, round: n,
          priorRounds: state.rounds.filter((round) => round.round < n), datasets: candidates.map((item) => item.dataset),
        });
        decision = decided.decision;
        await recordRound(db, id, token, {
          round: n, contentSha: doc.contentSha, candidateDigest: digest, verdict, overall: decided.overall,
          passed: decided.passed, blockingCount: decided.blockingCount,
          lint: submission.held_binding ? { heldPolicyIdentity: rt.policyIdentity, images: await heldImages(db, candidates, checkout, submission.target) } : null, decision, scripted: Boolean(script),
        });
        rt.onPhase(`recordRound:${decision === 'go' || decision === 'repair' ? decision : 'terminal'}`);
        if (DECISION_STATE[decision]) continue;
        state = await getSubmission(db, id);
      }
      await renew(db, id, token);

      if (decision === 'go') {
        if (submission.state === 'preparing') {
          if (rt.mode !== 'prepare') throw new StateError('held prepare required');
          const approved = (await getSubmission(db, id)).rounds.find((round) => round.round === n);
          if (approved.lint?.heldPolicyIdentity !== rt.policyIdentity) throw new StateError('held review policy changed');
          const { images } = await validateHeld(db, submission, candidates, { checkout, now: new Date((deps.clock ?? Date.now)()), release: false });
          if (canonicalJson(images) !== canonicalJson(approved.lint.images)) throw new StateError('held image changed');
          await markPrepared(db, id, token, { policyIdentity: rt.policyIdentity, images });
          rt.onPhase('held:prepared');
          continue;
        }
        try {
          await publishSubmission(db, id, token, { actor });
        } catch (error) {
          if (!(error instanceof ConflictError)) throw error;
          await rejectSubmission(db, id, token, { state: 'rejected', decision: 'conflict' });
          continue;
        }
        rt.onPhase('publishSubmission');
        continue;
      }

      // fixer (decision === 'repair')
      const roundRow = state.rounds.find((round) => round.round === n);
      const payload = fixerPayload(candidates);
      const files = payload.map((entry) => entry.file);
      const validateRows = makeRowRepairValidator({
        kind, candidates, ctx: context, live: live.live,
        deps: policyDeps({ kind, context: { root: live.root }, checkout }),
      });
      // A repaired blog draft must still be the post its source pack grounds.
      const validate = (plan) => {
        const check = validateRows(plan);
        if (!check.ok) return check;
        const unbound = packBindingErrors(kind, context, check.repaired, live.live, submission.idempotency_key, submission.release_at);
        return unbound.length ? { ok: false, errors: unbound, repaired: [] } : check;
      };
      // Pass the pack to the fixer and include its cited live business records
      // in the ground-truth references rendered by the fixer prompt.
      const fixEvidence = kind === 'blog' ? blogPackEvidence(context) : kind === 'roundup' ? roundupEvidence(context) : null;
      const references = grounded ? withPackReferences(agent.selectReferenceRecords(JSON.stringify(payload), live.live.businesses ?? []), fixEvidence, live.live.businesses) : [];
      const inventory = grounded ? await inventoryFor(live, candidates) : null;
      const lintFindings = KIND_RULES[kind].lint
        ? candidates.flatMap((item) => lintPost(item.payload, { businesses: live.live.businesses ?? [], now: context.now ? new Date(context.now) : undefined,
          roundup: item.dataset === 'posts' && Object.hasOwn(item.payload ?? {}, 'roundupCoverage') }).findings)
        : [];
      let repaired;
      try {
        if (script) {
          const plan = scriptedFix(script, submission.repairs);
          const check = validate(plan);
          if (!check.ok) throw new Error(`invalid repair plan: ${check.errors.join('; ')}`);
          repaired = check.repaired;
        } else {
          const result = await leased(() => fix({
            kind: POLICY_KIND[kind], gateVerdict: roundRow?.verdict, payload, validate, references, inventory, lintFindings, evidence: fixEvidence,
            schema: agent.rowRepairSchema(files), describeContract: describeRowContract,
            candidateKeys: candidates.map((item) => ({ file: fileOf(item.dataset), key: item.key })),
          }));
          repaired = result.check.repaired;
        }
      } catch (error) {
        // A lost lease or failed renewal is not a fixer failure: it ends this process.
        if (isLeaseFailure(error)) throw error;
        // No rows written: the round stays `repair`, so the loop (or a rerun) retries the
        // fixer; a second consecutive failure in this process closes the submission.
        fixerFailures += 1;
        if (fixerFailures >= 2) await rejectSubmission(db, id, token, { state: 'error', decision: 'error' });
        continue;
      }
      fixerFailures = 0;
      await addRepairRound(db, id, token, { fromRound: n, repairs: repaired });
      rt.onPhase('addRepairRound');
    } finally {
      live.cleanup();
    }
  }
}

async function publishTail({ db, id, token, actor, env, deps, previouslyNotified }) {
  const propagation = await propagate(db, { submissionId: id, token, actor, env, deps });
  const refreshed = await getSubmission(db, id);
  if (refreshed.submission.state === 'published') {
    const { recordPublishedPosts } = await import('./submit.mjs');
    await recordPublishedPosts(db, id, deps);
  }
  const last = refreshed.rounds.at(-1);
  const base = String(env.CONTENT_SITE_URL || '').replace(/\/+$/, '');
  const published = refreshed.items.map((item) => {
    const route = registry[item.dataset]?.route;
    return { dataset: item.dataset, key: item.key, rev: item.published_rev == null ? null : Number(item.published_rev), url: route ? `${base}${route.replace(':key', item.key)}` : `${base}/content-snapshot/${registry[item.dataset].file}` };
  });
  return {
    result: {
      submissionId: id, state: refreshed.submission.state, decision: refreshed.submission.decision,
      overall: last?.overall == null ? null : Number(last.overall), repairs: refreshed.submission.repairs,
      // Provenance belongs to judging time; a retired primary is not a fallback.
      // Keep it on every receipt, but request the runner notice only on the
      // first successful notification, not when an operator re-gates a publish.
      model: typeof last?.verdict?.model === 'string' ? last.verdict.model : null,
      ...(last?.verdict?.judgedByFallback === true ? { judgedByFallback: true,
        ...(!previouslyNotified && propagation.exitCode === 0 && propagation.notified ? { fallbackJudgeNotice: true } : {}) } : {}),
      liveSeq: refreshed.submission.live_seq == null ? null : Number(refreshed.submission.live_seq), published,
      deploy: propagation.deploy, smoke: propagation.smoke, notified: propagation.notified,
      ...(propagation.compensation ? { compensation: propagation.compensation } : {}),
      ...(propagation.reason ? { reason: propagation.reason } : {}),
    },
    exitCode: propagation.exitCode,
  };
}
