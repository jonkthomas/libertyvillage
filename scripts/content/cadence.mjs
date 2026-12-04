import { createHash, randomUUID } from 'node:crypto';
import { ClaimError, StateError, ValidationError } from './store.mjs';
import { createHttp, MANIFEST_PATH } from './smoke.mjs';
import { ALL } from './canonical.mjs';

const row = (result) => result.rows[0];
const number = (value) => Number(value);
const failed = new Set(['failed-before-submit', 'rejected', 'blocked', 'error']);
const outcomes = new Set([...failed, 'published', 'smoked', 'consumed', 'late-smoked']);
const slotColumns = 'target=$1 and week_start_utc=$2 and lane=$3 and slot_number=$4';
const dateText = '*, week_start_utc::text as week_start_utc';
const slotValues = ({ target, weekStart, lane, slotNumber }) => [target, weekStart, lane, slotNumber];
const publicSlot = (value) => { const slot = { ...value }; delete slot.claim_token; return slot; };

function dateValue(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ValidationError('invalid date');
  return date;
}
export function weekStartUtc(date) {
  const value = dateValue(date);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() - (value.getUTCDay() + 6) % 7);
  return value.toISOString().slice(0, 10);
}

// Holds outlive the runner's <=3600s lease. Their durable identity is the
// attached attempt; release must reacquire that SAME slot and present its token.
async function heldAttempt(client, db, { idempotencyKey, weekStart, slotNumber, token, submissionId }) {
  const ref = { target: db.target, weekStart, lane: 'content', slotNumber };
  const slot = await lockedSlot(client, db, ref, token);
  const attempt = row(await client.query(`select ${dateText} from content.cadence_attempts where idempotency_key=$1 for update`, [idempotencyKey]));
  if (!attempt || attempt.target !== db.target || attempt.week_start_utc !== weekStart || attempt.lane !== 'content' || attempt.slot_number !== slotNumber ||
      attempt.ordinal !== slot.attempt_ordinal || attempt.outcome !== null || (submissionId && number(attempt.submission_id) !== number(submissionId))) throw new StateError('held attempt mismatch');
  return { attempt, slot };
}

export async function admitHeld(client, db, hold) {
  const now = dateValue(hold.now ?? new Date());
  const due = dateValue(hold.releaseAt);
  if (weekStartUtc(now) !== hold.weekStart || weekStartUtc(due) !== hold.weekStart || due < now || ![0, 3].includes(due.getUTCDay()) || ![1, 2].includes(hold.slotNumber)) throw new ValidationError('held schedule must be this week Wednesday/Sunday');
  const { attempt } = await heldAttempt(client, db, hold);
  if (attempt.submission_id || attempt.source_pack_digest !== hold.context?.sourcePack?.fingerprint || !hold.context?.sourcePack?.pack) throw new StateError('held source/attempt mismatch');
  const occupied = await client.query(`select 1 from content.cadence_attempts a where target=$1 and lane='content' and intent_fingerprint=$2
    and idempotency_key<>$3 and (outcome is null or outcome in ('published','smoked','consumed','late-smoked') or
      exists(select 1 from content.submissions s where s.id=a.submission_id and s.held_binding is not null and s.live_seq is not null))`, [db.target, attempt.intent_fingerprint, hold.idempotencyKey]);
  if (occupied.rowCount) throw new StateError('held intent occupied');
  const used = await heldWeeklyOccupancy(client, db.target, hold.weekStart);
  if (used >= 2) throw new StateError('weekly blog target already occupied');
}

// Include committed/pending-smoke publications: an unknown public result never
// authorizes a third post. Dataset publication locks serialize the final check.
async function heldWeeklyOccupancy(client, target, weekStart, excludeId = null, includeHeld = true) {
  return Number(row(await client.query(`select count(distinct s.id)::int as n from content.submissions s
    where s.target=$1 and ($3::bigint is null or s.id<>$3) and s.kind='blog' and (
      ($4 and s.state in ('preparing','prepared') and s.held_binding->>'weekStart'=$2) or
      (s.state='published' and not exists(select 1 from content.cadence_attempts a where a.submission_id=s.id and a.target=s.target and a.lane='content' and a.slot_number between 101 and 107)
        and exists(select 1 from content.submission_items i
        join content.revisions r on r.dataset=i.dataset and r.key=i.key and r.rev=i.published_rev
        where i.submission_id=s.id and i.dataset='posts' and i.op='insert' and r.payload->>'category' is distinct from 'news'
          and (r.published_at at time zone 'UTC') >= $2::date and (r.published_at at time zone 'UTC') < $2::date + interval '7 days')))
    `, [target, weekStart, excludeId, includeHeld])).n);
}

export async function fenceHeldRelease(client, db, submission, { token, now = new Date() }) {
  const at = dateValue(now);
  const due = dateValue(submission.release_at);
  const { weekStart, slotNumber } = submission.held_binding;
  if (submission.target !== db.target || weekStartUtc(at) !== weekStart || at < due || at.toISOString().slice(0, 10) !== due.toISOString().slice(0, 10)) throw new StateError('held release not due in its date/week');
  const { attempt } = await heldAttempt(client, db, { idempotencyKey: submission.idempotency_key, weekStart, slotNumber, token, submissionId: submission.id });
  if (attempt.source_pack_digest !== submission.context?.sourcePack?.fingerprint) throw new StateError('held source/attempt mismatch');
  if (await heldWeeklyOccupancy(client, db.target, weekStart, submission.id, false) >= 2) throw new StateError('weekly blog target already met');
}

export async function terminalizeHeld(client, submission, outcome) {
  const { weekStart, slotNumber } = submission.held_binding;
  const ref = { target: submission.target, weekStart, lane: 'content', slotNumber };
  const slot = row(await client.query(`select ${dateText} from content.cadence_slots where ${slotColumns} for update`, slotValues(ref)));
  const attempt = row(await client.query('select * from content.cadence_attempts where idempotency_key=$1 for update', [submission.idempotency_key]));
  if (!slot || !attempt || number(attempt.submission_id) !== number(submission.id) || (attempt.outcome !== null && !failed.has(attempt.outcome))) throw new StateError('held attempt cannot close');
  // cadence outcome may have already recorded a terminal failure. Retain that
  // audit receipt while allowing the never-public submission to close/expire.
  if (attempt.outcome === null) await client.query('update content.cadence_attempts set outcome=$2,closed_at=now(),updated_at=now() where idempotency_key=$1', [submission.idempotency_key, outcome]);
  // A terminal attempt already released its slot state. A fresh reservation may
  // now exist even before its next recordAttempt advances the ordinal.
  if (attempt.outcome === null && slot.attempt_ordinal === attempt.ordinal && number(slot.submission_id) === number(submission.id)) {
    await client.query(`update content.cadence_slots set state='ready',claim_token=null,claim_owner=null,claimed_until=null where ${slotColumns}`, slotValues(ref));
  }
}

export async function expireHeld(db, { target, now = new Date(), actor }) {
  checkTarget(db, target);
  const at = dateValue(now);
  const found = (await db.query(`select id from content.submissions where target=$1 and state in ('preparing','prepared')
    and (held_binding->>'weekStart' < $2 or (release_at at time zone 'UTC')::date < $3::date) order by id`, [target, weekStartUtc(at), at.toISOString().slice(0, 10)])).rows;
  const { closeHeld } = await import('./store.mjs');
  const closed = [];
  for (const s of found) closed.push(await closeHeld(db, { submissionId: s.id, target, actor, reason: 'held-expired' }));
  return closed;
}
export function isoWeek(date) {
  const value = dateValue(date);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() + 3 - (value.getUTCDay() + 6) % 7);
  const year = value.getUTCFullYear();
  return { year, week: Math.round((value.getTime() - Date.UTC(year, 0, 4)) / 604800000) + 1 };
}
export function roundupSlug(weekStart) {
  const { year, week } = isoWeek(weekStart);
  return `liberty-village-news-week-${year}-w${String(week).padStart(2, '0')}`;
}
export async function createAliasObserver({ siteUrl, bypass, fetchImpl, dataset = 'posts' } = {}) {
  if (!['posts','businesses'].includes(dataset)) throw new ValidationError('invalid alias dataset');
  const http = createHttp({ siteUrl, bypass, fetchImpl });
  const response = await http.get(MANIFEST_PATH);
  // Preserve transport failures for the runner's bounded retry guidance. A
  // malformed 200 or expected 4xx refusal remains a state error instead.
  if (response.status === 0) throw new Error('network error');
  if (response.status >= 500 && response.status <= 599) throw new Error(`HTTP ${response.status}`);
  if (response.status !== 200) throw new StateError('alias manifest unavailable');
  let manifest;
  try { manifest = JSON.parse(response.body.toString('utf8')); }
  catch { throw new StateError('invalid alias manifest'); }
  const entries = manifest?.datasets?.[dataset]?.entries;
  if (manifest?.schema !== 1 || !/^[0-9a-f]{40}$/.test(manifest.snapshot_id ?? '')
    || typeof manifest.deployment_url !== 'string' || !manifest.deployment_url
    || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)
    || Object.keys(manifest.files).length !== ALL.length
    || ALL.some((dataset) => !/^[0-9a-f]{64}$/.test(manifest.files[`${dataset}.json`] ?? ''))
    || !Array.isArray(manifest.media) || !entries || typeof entries !== 'object' || Array.isArray(entries)
    || Object.values(entries).some((entry) => !Number.isInteger(entry?.rev) || entry.rev < 1
      || !/^[0-9a-f]{64}$/.test(entry.sha ?? ''))) throw new StateError('invalid alias manifest');
  return async (slug) => {
    const entry = entries[slug];
    return entry ? { rev: entry.rev, snapshotId: manifest.snapshot_id } : null;
  };
}
export async function currentLiveBusinessItems(db, { target, submissionId, observe }) {
  checkTarget(db, target);
  const id = number(submissionId);
  if (!Number.isSafeInteger(id) || id < 1 || typeof observe !== 'function') throw new ValidationError('invalid business observation');
  const items = (await db.query(`select i.key,i.published_rev from content.submissions s
    join content.submission_items i on i.submission_id=s.id
    join content.entries e on e.dataset=i.dataset and e.key=i.key and e.live_rev=i.published_rev
    join lateral (select g.* from content.gate_rounds g where g.submission_id=s.id order by g.round desc limit 1) g on true
    where s.id=$1 and s.target=$2 and s.kind='business' and s.state='published' and s.smoke_passed_at is not null
      and i.dataset='businesses' and i.op='insert' and i.smoke='passed' and i.published_rev is not null
      and g.passed=true and g.overall>=8 and g.blocking_count=0 order by i.key`, [id, target])).rows;
  const verifiedSlugs = [];
  for (const item of items) {
    const receipt = await observe(item.key);
    if (receipt?.snapshotId && number(receipt.rev) === number(item.published_rev)) verifiedSlugs.push(item.key);
  }
  return { submissionId: id, verifiedSlugs };
}
function checkTarget(db, target) {
  if (target !== db.target) throw new ValidationError('target mismatch');
}
function checkedSlot(db, ref) {
  if (!ref || !['content', 'roundup'].includes(ref.lane) || !Number.isInteger(Number(ref.slotNumber)) || Number(ref.slotNumber) < 1 || weekStartUtc(ref.weekStart) !== ref.weekStart) throw new ValidationError('invalid slot reference');
  checkTarget(db, ref.target);
  return slotValues(ref);
}
function checkLease(seconds) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) throw new ValidationError('invalid lease');
}
async function lockedSlot(client, db, ref, token) {
  const slot = row(await client.query(`select ${dateText} from content.cadence_slots where ${slotColumns} for update`, checkedSlot(db, ref)));
  if (!slot || !token || slot.claim_token !== token || !slot.claimed_until || new Date(slot.claimed_until) <= new Date()) throw new ClaimError();
  return slot;
}
export async function reserveSlot(db, { target, weekStart, lane, slotNumber, owner, leaseSeconds = 900 }) {
  const ref = { target, weekStart, lane, slotNumber };
  checkedSlot(db, ref);
  checkLease(leaseSeconds);
  if (typeof owner !== 'string' || !owner.trim()) throw new ValidationError('owner required');
  return db.tx(async (client) => {
    await client.query(`insert into content.cadence_slots(target,week_start_utc,lane,slot_number,roundup_slug)
      values($1,$2,$3,$4,$5) on conflict do nothing`, [...slotValues(ref), lane === 'roundup' ? roundupSlug(weekStart) : null]);
    const found = row(await client.query(`select ${dateText} from content.cadence_slots where target=$1 and week_start_utc=$2 and
      ${lane === 'roundup' ? "lane='roundup'" : 'lane=$3 and slot_number=$4'} for update`, lane === 'roundup' ? [target, weekStart] : slotValues(ref)));
    if (!found) throw new StateError('slot missing');
    if (found.claim_token && new Date(found.claimed_until) > new Date()) {
      return { slot: publicSlot(found), token: null, reserved: false, holder: found.claim_owner === owner ? 'self' : 'other' };
    }
    const token = randomUUID();
    const slot = row(await client.query(`update content.cadence_slots set claim_token=$5,claim_owner=$6,
      claimed_until=now()+($7 * interval '1 second') where ${slotColumns} returning ${dateText}`,
    [...slotValues({ target, weekStart, lane, slotNumber: found.slot_number }), token, owner, leaseSeconds]));
    return { slot: publicSlot(slot), token, reserved: true, holder: 'self' };
  });
}
export async function renewSlot(db, slotRef, token, { leaseSeconds = 900 } = {}) {
  checkLease(leaseSeconds);
  return db.tx(async (client) => {
    await lockedSlot(client, db, slotRef, token);
    return publicSlot(row(await client.query(`update content.cadence_slots set claimed_until=now()+($5 * interval '1 second')
      where ${slotColumns} returning ${dateText}`, [...slotValues(slotRef), leaseSeconds])));
  });
}
export async function releaseSlot(db, slotRef, token) {
  return db.tx(async (client) => {
    await lockedSlot(client, db, slotRef, token);
    return publicSlot(row(await client.query(`update content.cadence_slots set claim_token=null,claim_owner=null,claimed_until=null
      where ${slotColumns} returning ${dateText}`, slotValues(slotRef))));
  });
}
function keyFor(ref, ordinal) {
  return `cadence:${createHash('sha256').update(`${slotValues(ref).join('|')}|${ordinal}`).digest('hex')}`;
}
const evidenceRef = ({ target, weekStart, intentFingerprint }) => [target, weekStart, intentFingerprint];
export async function getEvidence(db, ref) {
  checkTarget(db, ref.target);
  return row(await db.query(`select *,week_start_utc::text as week_start_utc from content.cadence_evidence_retries
    where target=$1 and week_start_utc=$2 and intent_fingerprint=$3`, evidenceRef(ref))) ?? null;
}
export async function listEvidence(db, { target, weekStart }) {
  checkTarget(db, target);
  return (await db.query(`select *,week_start_utc::text as week_start_utc from content.cadence_evidence_retries
    where target=$1 and week_start_utc=$2 and state in ('claimed','pending','verified','retry') order by created_at`, [target, weekStart])).rows;
}
export async function unresolvedEvidence(db, { target, limit = 21 }) {
  checkTarget(db, target);
  if (!Number.isInteger(limit) || limit < 1 || limit > 21) throw new ValidationError('invalid evidence limit');
  return (await db.query(`select *,week_start_utc::text as week_start_utc from content.cadence_evidence_retries
    where target=$1 and state in ('claimed','pending','verified') order by content.cadence_evidence_retries.week_start_utc,created_at limit $2`, [target, limit])).rows;
}
export async function claimEvidence(db, { target, weekStart, intentFingerprint, originalKey, originalTitle, category }) {
  checkTarget(db, target);
  if (weekStartUtc(weekStart) !== weekStart || !intentFingerprint || !originalKey || !originalTitle) throw new ValidationError('invalid evidence claim');
  return db.tx(async (client) => {
    const original = row(await client.query(`select * from content.cadence_attempts
      where target=$1 and week_start_utc=$2 and lane='content' and intent_fingerprint=$3 and idempotency_key=$4
      and outcome='failed-before-submit' and submission_id is null`, [target, weekStart, intentFingerprint, originalKey]));
    if (!original) throw new StateError('original refusal missing');
    const token = randomUUID();
    const key = `evidence:${createHash('sha256').update(`${target}|${weekStart}|${intentFingerprint}`).digest('hex')}`;
    const inserted = row(await client.query(`insert into content.cadence_evidence_retries
      (target,week_start_utc,intent_fingerprint,original_key,original_digest,original_title,discovery_key,category,claim_token)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning *,week_start_utc::text as week_start_utc`,
    [target, weekStart, intentFingerprint, originalKey, original.source_pack_digest, originalTitle, key, category ?? null, token]));
    const existing = inserted ?? row(await client.query(`select *,week_start_utc::text as week_start_utc from content.cadence_evidence_retries
      where target=$1 and week_start_utc=$2 and intent_fingerprint=$3`, [target, weekStart, intentFingerprint]));
    return { claimed: Boolean(inserted), evidence: existing };
  });
}
export async function setEvidenceState(db, { target, weekStart, intentFingerprint, token, state }) {
  checkTarget(db, target);
  const allowed = { claimed: ['empty','pending','verified','closed'], pending: ['verified','closed'], verified: ['closed'], retry: ['closed'] };
  if (!Object.values(allowed).some((values) => values.includes(state))) throw new ValidationError('invalid evidence state');
  return db.tx(async (client) => {
    const current = row(await client.query(`select *,week_start_utc::text as week_start_utc from content.cadence_evidence_retries
      where target=$1 and week_start_utc=$2 and intent_fingerprint=$3 for update`, evidenceRef({ target, weekStart, intentFingerprint })));
    if (!current || current.claim_token !== token || !allowed[current.state]?.includes(state)) throw new ClaimError();
    return row(await client.query(`update content.cadence_evidence_retries set state=$4,updated_at=now()
      where target=$1 and week_start_utc=$2 and intent_fingerprint=$3 returning *,week_start_utc::text as week_start_utc`,
    [...evidenceRef({ target, weekStart, intentFingerprint }), state]));
  });
}
export async function recordEvidenceRetry(db, { slotRef, token, intentFingerprint, topicKey, sourcePackDigest, evidenceToken }) {
  if (slotRef.lane !== 'content' || slotRef.slotNumber < 1 || slotRef.slotNumber > 4 || !sourcePackDigest) throw new ValidationError('invalid retry slot');
  return db.tx(async (client) => {
    const evidence = row(await client.query(`select * from content.cadence_evidence_retries
      where target=$1 and week_start_utc=$2 and intent_fingerprint=$3 for update`, evidenceRef({ target: slotRef.target, weekStart: slotRef.weekStart, intentFingerprint })));
    if (!evidence || evidence.claim_token !== evidenceToken || evidence.state !== 'verified' || evidence.retry_key || evidence.original_digest === sourcePackDigest) throw new ClaimError();
    const slot = await lockedSlot(client, db, slotRef, token);
    if (slot.state === 'consumed') throw new StateError('slot consumed');
    const occupied = row(await client.query(`select 1 from content.cadence_attempts where ${slotColumns} limit 1`, slotValues(slotRef)));
    if (occupied) throw new StateError('retry slot not unused');
    const duplicate = row(await client.query(`select 1 from content.cadence_attempts where target=$1 and week_start_utc=$2
      and lane='content' and intent_fingerprint=$3 and idempotency_key<>$4 limit 1`,
    [slotRef.target, slotRef.weekStart, intentFingerprint, evidence.original_key]));
    if (duplicate) throw new StateError('retry already attempted');
    const ordinal = slot.attempt_ordinal + 1;
    const key = keyFor(slotRef, ordinal);
    await client.query(`insert into content.cadence_attempts(target,week_start_utc,lane,slot_number,ordinal,
      intent_fingerprint,topic_key,idempotency_key,source_pack_digest) values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...slotValues(slotRef), ordinal, intentFingerprint, topicKey, key, sourcePackDigest]);
    await client.query(`update content.cadence_slots set attempt_ordinal=$5,state='attempting' where ${slotColumns}`,
    [...slotValues(slotRef), ordinal]);
    await client.query(`update content.cadence_evidence_retries set state='retry',retry_slot=$4,retry_key=$5,retry_digest=$6,updated_at=now()
      where target=$1 and week_start_utc=$2 and intent_fingerprint=$3`,
    [...evidenceRef({ target: slotRef.target, weekStart: slotRef.weekStart, intentFingerprint }), slotRef.slotNumber, key, sourcePackDigest]);
    return { ordinal, idempotencyKey: key, existing: false };
  });
}
export async function recordAttempt(db, { slotRef, token, intentFingerprint, topicKey, sourcePackDigest }) {
  if (![intentFingerprint, topicKey, sourcePackDigest].every((v) => typeof v === 'string' && v.trim())) throw new ValidationError('attempt metadata required');
  return db.tx(async (client) => {
    const slot = await lockedSlot(client, db, slotRef, token);
    const prior = (await client.query(`select ${dateText} from content.cadence_attempts where ${slotColumns} order by ordinal desc`, slotValues(slotRef))).rows;
    const latest = prior[0];
    if (latest && (latest.outcome === null || latest.outcome === 'published' || latest.outcome === 'smoked')) {
      return { ordinal: latest.ordinal, idempotencyKey: latest.idempotency_key, existing: true };
    }
    if (latest?.outcome === 'consumed' || slot.state === 'consumed') throw new StateError('slot consumed');
    if (prior.some((attempt) => attempt.intent_fingerprint === intentFingerprint)) throw new ValidationError('intent already attempted');
    const ordinal = slot.attempt_ordinal + 1;
    const idempotencyKey = keyFor(slotRef, ordinal);
    await client.query(`insert into content.cadence_attempts(target,week_start_utc,lane,slot_number,ordinal,
      intent_fingerprint,topic_key,idempotency_key,source_pack_digest) values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...slotValues(slotRef), ordinal, intentFingerprint, topicKey, idempotencyKey, sourcePackDigest]);
    await client.query(`update content.cadence_slots set attempt_ordinal=$5,state='attempting' where ${slotColumns}`,
      [...slotValues(slotRef), ordinal]);
    return { ordinal, idempotencyKey, existing: false };
  });
}
async function lockedAttempt(client, db, idempotencyKey, token) {
  const attempt = row(await client.query(`select ${dateText} from content.cadence_attempts where idempotency_key=$1`, [idempotencyKey]));
  if (!attempt) throw new StateError('attempt missing');
  const ref = { target: attempt.target, weekStart: attempt.week_start_utc, lane: attempt.lane, slotNumber: attempt.slot_number };
  await lockedSlot(client, db, ref, token);
  return { attempt, ref };
}
export async function attachSubmission(db, { idempotencyKey, token, submissionId }) {
  return db.tx(async (client) => {
    const { attempt, ref } = await lockedAttempt(client, db, idempotencyKey, token);
    if (attempt.submission_id && number(attempt.submission_id) !== number(submissionId)) throw new StateError('submission mismatch');
    if (attempt.outcome && failed.has(attempt.outcome)) throw new StateError('attempt closed');
    const submission = row(await client.query('select id,target,idempotency_key from content.submissions where id=$1', [submissionId]));
    if (!submission || submission.target !== ref.target || submission.idempotency_key !== idempotencyKey) throw new ValidationError('submission identity mismatch');
    await client.query('update content.cadence_attempts set submission_id=$2,updated_at=now() where idempotency_key=$1', [idempotencyKey, submissionId]);
    await client.query(`update content.cadence_slots set submission_id=$5,state='submitted' where ${slotColumns}`, [...slotValues(ref), submissionId]);
    return { ...attempt, submission_id: submissionId };
  });
}
export async function recordAttemptOutcome(db, { idempotencyKey, token, outcome, observe }) {
  if (!outcomes.has(outcome)) throw new ValidationError('invalid outcome');
  return db.tx(async (client) => {
    const { attempt, ref } = await lockedAttempt(client, db, idempotencyKey, token);
    if (attempt.outcome === outcome) return attempt;
    if (attempt.outcome && attempt.outcome !== 'published' && attempt.outcome !== 'smoked') throw new StateError('attempt closed');
    if (attempt.outcome === 'smoked' && !['consumed','late-smoked'].includes(outcome)) throw new StateError('invalid outcome transition');
    if (outcome === 'late-smoked') {
      if (attempt.outcome !== 'smoked' || !attempt.submission_id || typeof observe !== 'function') throw new StateError('late smoke requires observation');
      const submission = row(await client.query(`select smoke_passed_at,kind from content.submissions
        where id=$1 and target=$2 and state='published'`, [attempt.submission_id, ref.target]));
      if (!submission?.smoke_passed_at) throw new StateError('submission not smoked');
      const actualWeek = weekStartUtc(submission.smoke_passed_at);
      if (actualWeek <= ref.weekStart) throw new StateError('smoke not late');
      if (ref.lane === 'roundup' || (ref.lane === 'content' && ref.slotNumber >= 101 && ref.slotNumber <= 107)) {
        // Roundup and backfill do not count in the actual smoke week, so prove
        // their own current-live revision directly instead of using that count.
        const live = await currentLiveSubmission(db, { target: ref.target, submissionId: attempt.submission_id, observe });
        if (!live.live || (ref.lane === 'roundup' ? submission.kind !== 'roundup' || live.slug !== roundupSlug(ref.weekStart) : submission.kind !== 'blog')) throw new StateError('late submission is not current-live');
      } else {
        const counted = await countCurrentWeek(db, { target: ref.target, weekStart: actualWeek, observe });
        if (!counted.content.some((item) => item.submissionId === number(attempt.submission_id))) throw new StateError('late submission is not current-live');
      }
    }
    if (outcome === 'consumed') {
      if (!attempt.submission_id) throw new StateError('submission missing');
      if (attempt.outcome !== 'smoked' || typeof observe !== 'function') throw new StateError('consumed requires smoke and observation');
      if (ref.lane === 'content' && ref.slotNumber >= 101 && ref.slotNumber <= 107) {
        const live = await currentLiveSubmission(db, { target: ref.target, submissionId: attempt.submission_id, observe });
        if (!live.live || live.kind !== 'blog' || weekStartUtc(live.smokePassedAt) !== ref.weekStart) throw new StateError('submission is not current-live for label week');
      } else {
        const counted = await countCurrentWeek(db, { target: ref.target, weekStart: ref.weekStart, observe });
        const laneItems = ref.lane === 'roundup' ? counted.roundup : counted.content;
        if (!laneItems.some((item) => item.submissionId === number(attempt.submission_id))) throw new StateError('submission is not current-live');
      }
    }
    const next = row(await client.query(`update content.cadence_attempts set outcome=$2,updated_at=now(),closed_at=now()
      where idempotency_key=$1 returning ${dateText}`, [idempotencyKey, outcome]));
    await client.query(`update content.cadence_slots set state=$5 where ${slotColumns}`,
      [...slotValues(ref), failed.has(outcome) ? 'ready' : outcome]);
    return next;
  });
}
export async function consumedFingerprints(db, { target }) {
  checkTarget(db, target);
  // Pending and published attempts are unavailable too: a week rollover must
  // not spend another idempotency key on the same in-flight intent. Once-public
  // held work remains unavailable after compensation, without claiming success.
  return (await db.query(`select distinct intent_fingerprint from content.cadence_attempts a
    where target=$1 and lane='content' and (outcome is null or outcome in ('published','smoked','consumed','late-smoked') or
      exists(select 1 from content.submissions s where s.id=a.submission_id and s.held_binding is not null and s.live_seq is not null))
    order by intent_fingerprint`, [target])).rows.map((r) => r.intent_fingerprint);
}

// Reserve attempts spend the cap even after rejection. Attribute them to both
// their ledger week and their real creation week so historical backfill cannot
// repeatedly reset the live week's shared reserve allowance.
export async function reserveBudget(db, { target, weekStart }) {
  checkTarget(db, target);
  if (weekStartUtc(weekStart) !== weekStart) throw new ValidationError('invalid week start');
  const attempts = (await db.query(`select topic_key from content.cadence_attempts
    where target=$1 and lane='content' and topic_key like 'reserve:%'
      and (week_start_utc=$2::date or ((created_at at time zone 'UTC') >= $2::timestamp
        and (created_at at time zone 'UTC') < $2::timestamp + interval '7 days'))`, [target, weekStart])).rows;
  return { used: attempts.length, categories: [...new Set(attempts.map((a) => a.topic_key)
    .filter((key) => key.startsWith('reserve:dir:')).map((key) => key.slice('reserve:dir:'.length)))].sort() };
}

// Open (unsettled) attempts of one lane, oldest first. The blog lane and the
// roundup lane (docs/specs/weekly-roundup-v2.md §10.3.1) share the filter.
export async function unresolvedAttempts(db, { target, lane, limit = 3 }) {
  checkTarget(db, target);
  if (!['content', 'roundup'].includes(lane)) throw new ValidationError('invalid unresolved lane');
  if (!Number.isInteger(limit) || limit < 1 || limit > 21) throw new ValidationError('invalid unresolved limit');
  return (await db.query(`select ${dateText} from content.cadence_attempts a
    where a.target=$1 and a.lane=$2 and (a.outcome is null or a.outcome in ('published','smoked'))
    order by a.week_start_utc,a.slot_number,a.ordinal limit $3`, [target, lane, limit])).rows;
}

// Whether one published submission's own posts insert is current-live: the DB
// entry is still at its published_rev, its final gate round passed, and the
// hosted alias serves that exact rev. This proves historical label receipts and
// late roundup slugs independently of weekly cadence counts.
export async function currentLiveSubmission(db, { target, submissionId, observe }) {
  checkTarget(db, target);
  const id = number(submissionId);
  if (!Number.isSafeInteger(id) || id < 1) throw new ValidationError('invalid submission id');
  if (typeof observe !== 'function') throw new StateError('observer required');
  const found = row(await db.query(`select i.key as slug,s.id as submission_id,s.kind,i.published_rev,s.smoke_passed_at
    from content.submissions s join content.submission_items i on i.submission_id=s.id
    join content.entries e on e.dataset=i.dataset and e.key=i.key and e.live_rev=i.published_rev
    join content.revisions r on r.dataset=i.dataset and r.key=i.key and r.rev=i.published_rev
    join lateral (select g.* from content.gate_rounds g where g.submission_id=s.id order by g.round desc limit 1) g on true
    where s.id=$1 and s.target=$2 and s.state='published' and s.smoke_passed_at is not null and i.smoke='passed'
      and i.dataset='posts' and i.op='insert' and i.published_rev is not null
      and g.passed=true and g.overall>=8 and g.blocking_count=0
      and (s.kind<>'blog' or r.payload->>'category' is distinct from 'news')
    order by i.key limit 1`, [id, target]));
  if (!found) return { submissionId: id, live: false };
  const receipt = await observe(found.slug);
  const live = Boolean(receipt?.snapshotId) && number(receipt.rev) === number(found.published_rev);
  return { submissionId: id, kind: found.kind, slug: found.slug, publishedRev: found.published_rev, smokePassedAt: found.smoke_passed_at, live };
}

// Cadence and missed-week monitoring credit only regular posts smoked within
// the requested UTC week. A historical backfill receipt never changes a quota.
export async function countCurrentWeek(db, { target, weekStart, observe }) {
  checkTarget(db, target);
  if (weekStartUtc(weekStart) !== weekStart) throw new ValidationError('invalid week start');
  const rows = (await db.query(`select distinct on (i.key,s.kind) i.key as slug,s.id as submission_id,
      i.published_rev,s.smoke_passed_at,s.kind,r.payload->>'category' as category
    from content.submissions s join content.submission_items i on i.submission_id=s.id
    join content.entries e on e.dataset=i.dataset and e.key=i.key and e.live_rev=i.published_rev
    join content.revisions r on r.dataset=i.dataset and r.key=i.key and r.rev=i.published_rev
    join lateral (select g.* from content.gate_rounds g where g.submission_id=s.id order by g.round desc limit 1) g on true
    left join content.cadence_attempts backfill on backfill.submission_id=s.id and backfill.target=s.target
      and backfill.lane='content' and backfill.slot_number between 101 and 107
    where s.target=$1 and backfill.submission_id is null
      and (s.smoke_passed_at at time zone 'UTC') >= $2::timestamp
      and (s.smoke_passed_at at time zone 'UTC') < $2::timestamp + interval '7 days'
      and s.smoke_passed_at is not null
      and s.state='published' and i.smoke='passed' and i.dataset='posts' and i.op='insert'
      and i.published_rev is not null and g.passed=true and g.overall>=8 and g.blocking_count=0
      and ((s.kind='blog' and r.payload->>'category' is distinct from 'news')
        or (s.kind='roundup' and r.payload->>'category'='news' and i.key=$3))
    order by i.key,s.kind,s.id desc`, [target, weekStart, roundupSlug(weekStart)])).rows;
  const mapped = rows.map((r) => ({ slug: r.slug, submissionId: number(r.submission_id), publishedRev: r.published_rev, smokePassedAt: r.smoke_passed_at }));
  const classify = (items) => ({ content: items.filter((_, index) => rows[index].kind === 'blog'), roundup: items.filter((_, index) => rows[index].kind === 'roundup') });
  const dbOnly = classify(mapped);
  const observed = [];
  if (typeof observe === 'function') {
    for (const item of mapped) {
      const receipt = await observe(item.slug);
      if (receipt?.snapshotId && number(receipt.rev) === number(item.publishedRev)) observed.push(item);
    }
  }
  const { content, roundup } = classify(mapped.map((item) => observed.includes(item) ? item : null));
  const liveContent = content.filter(Boolean);
  const liveRoundup = roundup.filter(Boolean);
  return { content: liveContent, roundup: liveRoundup, observer: typeof observe === 'function' ? 'available' : 'unavailable', contentCount: liveContent.length,
    roundupCount: liveRoundup.length, met: liveContent.length >= 2 && liveRoundup.length >= 1,
    dbOnly: { ...dbOnly, contentCount: dbOnly.content.length, roundupCount: dbOnly.roundup.length } };
}
export async function recordMissedAlert(db, { target, weekStart, alertKind, counts, failureClass }) {
  checkTarget(db, target);
  if (weekStartUtc(weekStart) !== weekStart || !['WEEKLY_CONTENT_MISSED', 'WEEKLY_NEWS_MISSED'].includes(alertKind)) throw new ValidationError('invalid alert');
  const safeCounts = { content: counts?.contentCount ?? counts?.content,
    roundup: counts?.roundupCount ?? counts?.roundup };
  if (![safeCounts.content, safeCounts.roundup].every((value) => Number.isInteger(value) && value >= 0)
    || typeof failureClass !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(failureClass)) throw new ValidationError('invalid alert counts or failure class');
  const notificationKey = `cadence-alert:${target}:${weekStart}:${alertKind}`;
  const inserted = row(await db.query(`insert into content.cadence_alerts(target,week_start_utc,alert_kind,notification_key,counts,failure_class)
    values($1,$2,$3,$4,$5::json,$6) on conflict do nothing returning ${dateText}`,
  [target, weekStart, alertKind, notificationKey, JSON.stringify(safeCounts), failureClass]));
  const alert = inserted ?? row(await db.query(`select ${dateText} from content.cadence_alerts where target=$1 and week_start_utc=$2 and alert_kind=$3`, [target, weekStart, alertKind]));
  return { alert, created: Boolean(inserted) };
}
export async function deliverPendingAlerts(db, { target, send, maxAttempts = 5 }) {
  checkTarget(db, target);
  if (typeof send !== 'function' || !Number.isInteger(maxAttempts) || maxAttempts < 1) throw new ValidationError('invalid alert delivery');
  const pending = (await db.query(`select target,week_start_utc::text as week_start_utc,alert_kind from content.cadence_alerts
    where target=$1 and delivered_at is null and delivery_attempts<$2 order by created_at`, [target, maxAttempts])).rows;
  const summary = { delivered: 0, failed: 0, pending: pending.length };
  for (const item of pending) {
    await db.tx(async (client) => {
      const alert = row(await client.query(`select ${dateText} from content.cadence_alerts where target=$1 and week_start_utc=$2
        and alert_kind=$3 for update`, [item.target, item.week_start_utc, item.alert_kind]));
      if (alert.delivered_at || alert.delivery_attempts >= maxAttempts) return;
      try {
        await send({ target: alert.target, weekStart: alert.week_start_utc,
          alertKind: alert.alert_kind, notificationKey: alert.notification_key, counts: alert.counts,
          failureClass: alert.failure_class });
        await client.query(`update content.cadence_alerts set delivered_at=now(),delivery_attempts=delivery_attempts+1,last_error=null
          where target=$1 and week_start_utc=$2 and alert_kind=$3`, [item.target, item.week_start_utc, item.alert_kind]);
        summary.delivered++;
      } catch (error) {
        await client.query(`update content.cadence_alerts set delivery_attempts=delivery_attempts+1,last_error=$4
          where target=$1 and week_start_utc=$2 and alert_kind=$3`,
        [item.target, item.week_start_utc, item.alert_kind, String(error?.code ?? 'delivery-failed').slice(0, 120)]);
        summary.failed++;
      }
    });
  }
  return summary;
}
export async function evaluateDeadline(db, { target, weekStart, now = new Date(), observe }) {
  checkTarget(db, target);
  if (typeof observe !== 'function') throw new StateError('observer required');
  if (dateValue(now) < new Date(Date.parse(`${weekStart}T00:00:00Z`) + 7 * 86400000)) return { due: false, alerts: [] };
  const counts = await countCurrentWeek(db, { target, weekStart, observe });
  const alerts = [];
  for (const [missing, kind] of [[counts.contentCount < 2, 'WEEKLY_CONTENT_MISSED'], [counts.roundupCount < 1, 'WEEKLY_NEWS_MISSED']]) {
    if (missing) alerts.push(await recordMissedAlert(db, { target, weekStart, alertKind: kind,
      counts: { content: counts.contentCount, roundup: counts.roundupCount }, failureClass: 'deadline-missed' }));
  }
  return { due: true, counts, alerts };
}
