#!/usr/bin/env node
// Topic queue + per-topic candidate planner for the autonomous content loop.
//
// Abandonment is a property of a topic, not of the blog/seo lane. The durable
// ladder issue stays one-per-kind; the topics{} block inside it is what rotates.
import fs from 'node:fs';
import path from 'node:path';
import { topicKey } from '../lib/topic-key.mjs';
import { siteRedirects } from '../content/redirects.mjs';
export { topicKey } from '../lib/topic-key.mjs';
import { fileURLToPath } from 'node:url';
import {
  emptyCandidateState,
  emptyTopicState,
  parseCandidateState,
  recomputeCandidateRollups,
  renderCandidateState,
  applyCandidateEvent,
} from './candidate-state.mjs';
import {
  ABANDON_EXPIRY_DAYS,
  MAX_CANDIDATE_REGENERATIONS,
  MAX_QUEUE_ATTEMPTS as RECOVERY_MAX_QUEUE_ATTEMPTS,
  REGENERATION_COOLDOWN_HOURS,
  expireAbandonedTopics,
  isTopicAbandoned,
  selectNextTopic,
} from './recovery.mjs';
import { writeOutput } from './github.mjs';
import { KIND_POLICIES } from './constants.mjs';
import { extractReferencedBusinesses } from '../lib/referenced-businesses.mjs';
import { buildSourcePack, directoryTopicPremises, DIRECTORY_FACETS, SEASONAL_PROMPTS } from './blog-source-pack.mjs';
import { pageFromUrl } from '../content/refresh.mjs';
import { refreshBindingRecord } from '../lib/refresh-pages.mjs';
import { GROWTH_HINT, growthHints, topicSupplyMetadata, withTopicSupplyMetadata, isTopicRetirementUpdate } from '../lib/topic-retirement.mjs';
export { growthHints, topicSupplyMetadata, withTopicSupplyMetadata } from '../lib/topic-retirement.mjs';

export const MAX_QUEUE_ATTEMPTS = RECOVERY_MAX_QUEUE_ATTEMPTS;
export const ABANDONMENT_EXPIRY_DAYS = ABANDON_EXPIRY_DAYS;
export const TOPIC_QUEUE_VERSION = 1;
export const SUPPLY = Object.freeze({ target: 16, lowWater: 8, maxQueueBytes: 8 * 1024 * 1024, maxRows: 10000 });

const HOUR_MS = 60 * 60 * 1000;
const ABANDON_REASON = `every bounded candidate failed (${MAX_CANDIDATE_REGENERATIONS}/${MAX_CANDIDATE_REGENERATIONS} regenerations); escalating once to a human`;
const DEFAULT_QUEUE_REL = 'data/topic-queue.json';

const iso = (now) => (now instanceof Date ? now.toISOString() : String(now));
const nowMs = (now) => {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number') return now;
  return Date.parse(String(now));
};

function defaultBranchPrefix(kind) {
  const prefixes = KIND_POLICIES[kind]?.headPrefixes;
  return Array.isArray(prefixes) && prefixes[0] ? prefixes[0] : `${kind}/auto-`;
}

function hoursSince(timestamp, now) {
  const then = Date.parse(timestamp ?? '');
  const ms = nowMs(now);
  if (!Number.isFinite(then) || !Number.isFinite(ms)) return null;
  return (ms - then) / HOUR_MS;
}

function clone(value) {
  return structuredClone(value);
}

function kindQueue(queue, kind) {
  return (Array.isArray(queue?.topics) ? queue.topics : []).filter((entry) => entry?.kind === kind);
}

function topicOf(state, key) {
  return state?.topics?.[key] ?? emptyTopicState();
}

function emptyQueue() {
  return { version: TOPIC_QUEUE_VERSION, topics: [] };
}

export function queuePath() {
  if (process.env.TOPIC_QUEUE_PATH) return path.resolve(process.env.TOPIC_QUEUE_PATH);
  return path.resolve(process.cwd(), DEFAULT_QUEUE_REL);
}

export function loadTopicQueue(filePath = queuePath()) {
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > SUPPLY.maxQueueBytes) throw new Error('topic queue census unavailable: queue byte limit');
  try {
    if (!fs.existsSync(filePath)) return emptyQueue();
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.topics)) throw new Error('invalid queue');
    const topics = value.topics.filter((entry) => entry && typeof entry === 'object');
    return { version: TOPIC_QUEUE_VERSION, topics };
  } catch {
    throw new Error('topic queue census unavailable: unreadable or invalid queue');
  }
}

export function saveTopicQueue(queue, filePath = queuePath()) {
  const next = {
    version: TOPIC_QUEUE_VERSION,
    topics: Array.isArray(queue?.topics) ? queue.topics : [],
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function appendTopic(queue, { kind, title, source, rationale, addedAt, branchPrefix, attempts = 0 } = {}) {
  if (!kind || !title) return { queue, added: false, reason: 'kind and title are required' };
  const key = topicKey(kind, title, branchPrefix ?? defaultBranchPrefix(kind));
  const current = Array.isArray(queue?.topics) ? queue.topics : [];
  if (current.some((entry) => entry.key === key)) {
    return { queue: queue ?? emptyQueue(), added: false, key, reason: 'topic already queued' };
  }
  const entry = {
    key,
    kind,
    title: String(title).trim(),
    source: source ?? 'implicit-discovery',
    rationale: rationale ?? '',
    addedAt: addedAt ?? new Date().toISOString(),
    attempts: Number.isInteger(attempts) ? attempts : 0,
    branchPrefix: branchPrefix ?? defaultBranchPrefix(kind),
  };
  return { queue: { version: TOPIC_QUEUE_VERSION, topics: [...current, entry] }, added: true, key, entry };
}

export function selectEligibleTopic({ queue, state, kind, now } = {}) {
  return selectNextTopic(queue, { ...state, kind: kind ?? state?.kind }, now);
}

function applyExpiry(state, queue, now) {
  const nextState = expireAbandonedTopics(clone(state), now);
  const nextQueue = clone(queue);
  if (Array.isArray(nextQueue?.topics)) {
    nextQueue.topics = nextQueue.topics.map((entry) => {
      const before = state?.topics?.[entry.key];
      const after = nextState.topics?.[entry.key];
      if (before?.abandoned && after && !after.abandoned) return { ...entry, attempts: 0 };
      return entry;
    });
  }
  return { state: nextState, queue: nextQueue };
}

function mirrorLegacyTopic(state, queue, kind, now) {
  if (Object.keys(state.topics ?? {}).length > 0) return state;
  if (!state.regenerations && !state.lastFailureAt && !state.abandoned) return state;
  const selected = selectEligibleTopic({ queue, state: { ...state, topics: {} }, kind, now });
  if (!selected) return state;
  return {
    ...state,
    topics: {
      [selected.key]: {
        regenerations: Number.isInteger(state.regenerations) ? state.regenerations : 0,
        lastFailureAt: state.lastFailureAt ?? null,
        abandoned: state.abandoned === true,
        abandonedAt: state.abandoned ? (state.lastFailureAt ?? iso(now)) : null,
        reason: state.lastReason ?? null,
      },
    },
  };
}

export function hydrateQueue(queue, state) {
  const topics = state?.topics ?? {};
  return {
    version: TOPIC_QUEUE_VERSION,
    topics: (Array.isArray(queue?.topics) ? queue.topics : []).map((entry) => {
      const topic = topics[entry.key];
      if (!topic || !Number.isInteger(topic.attempts)) return entry;
      return { ...entry, attempts: topic.attempts };
    }),
  };
}

function persistAttempts(state, queue) {
  const topics = { ...(state.topics ?? {}) };
  for (const entry of queue?.topics ?? []) {
    if (!topics[entry.key]) continue;
    topics[entry.key] = { ...topics[entry.key], attempts: Number.isInteger(entry.attempts) ? entry.attempts : 0 };
  }
  return { ...state, topics };
}

function incrementAttempts(queue, key) {
  if (!queue || !Array.isArray(queue.topics)) return queue;
  return {
    ...queue,
    topics: queue.topics.map((entry) => (
      entry.key === key ? { ...entry, attempts: (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1 } : entry
    )),
  };
}

export function applyTopicEvent(state, { key, action, at, reason, topicKey: topic } = {}) {
  return applyCandidateEvent(state, { key, action, at, reason, topicKey: topic });
}

export function recordTopicFailure({ queue, state, kind, now, key, topicKey: topic, reason } = {}) {
  const stamp = iso(now);
  const current = topicOf(state, topic);
  const spent = Number.isInteger(current.regenerations) ? current.regenerations : 0;
  const action = spent >= MAX_CANDIDATE_REGENERATIONS ? 'abandon-topic' : 'close-and-regenerate';
  const applied = applyTopicEvent(state, { key, action, at: stamp, reason, topicKey: topic });
  const nextQueue = applied.changed ? incrementAttempts(queue, topic) : queue;
  const rolled = recomputeCandidateRollups(applied.state, { queue: nextQueue, kind, now: stamp });
  const withAttempts = persistAttempts(rolled, nextQueue);
  const nextTopic = topicOf(withAttempts, topic);
  return {
    action,
    recorded: applied.changed,
    generate: false,
    topicKey: topic,
    regenerations: nextTopic.regenerations,
    reason: applied.reason,
    state: withAttempts,
    queue: nextQueue,
  };
}

export function planTopicCandidate({ queue, state, kind, now, excludeKeys = [] } = {}) {
  const migrated = {
    ...emptyCandidateState(kind),
    ...state,
    kind,
    topics: state?.topics ?? {},
    seen: Array.isArray(state?.seen) ? state.seen : [],
  };
  const mirrored = mirrorLegacyTopic(migrated, queue, kind, now);
  const expired = applyExpiry(mirrored, queue, now);
  const rolled = recomputeCandidateRollups(expired.state, { queue: expired.queue, kind, now });
  const selected = selectEligibleTopic({
    queue: expired.queue,
    state: { ...rolled, excludeKeys },
    kind,
    now,
  });

  if (!selected) {
    const scoped = kindQueue(expired.queue, kind);
    return {
      action: 'wait',
      reason: 'no eligible topics',
      generate: false,
      topicKey: null,
      regenerations: rolled.regenerations,
      state: persistAttempts({ ...rolled, abandoned: scoped.length === 0 ? false : rolled.abandoned }, expired.queue),
      queue: expired.queue,
    };
  }

  const topic = topicOf(rolled, selected.key);
  if (topic.regenerations >= MAX_CANDIDATE_REGENERATIONS) {
    const stamp = iso(now);
    const key = `${kind}:ladder:${selected.key}:${topic.regenerations}:abandon-topic`;
    const applied = applyTopicEvent(rolled, { key, action: 'abandon-topic', at: stamp, reason: ABANDON_REASON, topicKey: selected.key });
    const next = recomputeCandidateRollups(applied.state, { queue: expired.queue, kind, now: stamp });
    return {
      action: 'abandon-topic',
      reason: ABANDON_REASON,
      generate: false,
      topicKey: selected.key,
      regenerations: topic.regenerations,
      state: persistAttempts(next, expired.queue),
      queue: expired.queue,
    };
  }

  if (topic.lastFailureAt) {
    const idle = hoursSince(topic.lastFailureAt, now);
    if (idle === null) {
      return {
        action: 'wait',
        reason: 'blocked-at timestamp is unreadable; waiting rather than regenerating',
        generate: false,
        topicKey: selected.key,
        regenerations: topic.regenerations,
        state: persistAttempts(rolled, expired.queue),
        queue: expired.queue,
      };
    }
    if (idle < REGENERATION_COOLDOWN_HOURS) {
      return {
        action: 'wait',
        reason: `cooling down: ${idle.toFixed(1)}h of ${REGENERATION_COOLDOWN_HOURS}h elapsed`,
        generate: false,
        topicKey: selected.key,
        regenerations: topic.regenerations,
        state: persistAttempts(rolled, expired.queue),
        queue: expired.queue,
      };
    }
    return {
      action: 'generate',
      reason: `cooldown elapsed after a discarded ${kind} candidate; generating regeneration ${topic.regenerations}/${MAX_CANDIDATE_REGENERATIONS}`,
      generate: true,
      topicKey: selected.key,
      regenerations: topic.regenerations,
      state: persistAttempts(rolled, expired.queue),
      queue: expired.queue,
    };
  }

  return {
    action: 'generate',
    reason: 'no candidate is in flight',
    generate: true,
    topicKey: selected.key,
    regenerations: topic.regenerations,
    state: persistAttempts(rolled, expired.queue),
    queue: expired.queue,
  };
}

export function parseTopicalState(body, kind) {
  return parseCandidateState(body, kind);
}

export function renderTopicalState(state) {
  return renderCandidateState(state);
}

export function queueEntryTitle(queue, key) {
  const entry = (queue?.topics ?? []).find((item) => item.key === key);
  return entry?.title ?? '';
}

const SERPAPI_QUERIES = [
  'Liberty Village Toronto',
  'things to do in Liberty Village',
  'Liberty Village restaurants',
];

function titleFromQuery(query) {
  const cleaned = String(query ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.replace(/\b\w/g, (char) => char.toUpperCase());
}

function titleFromPath(pathValue) {
  const slug = String(pathValue ?? '').replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? '';
  if (!slug) return '';
  return titleFromQuery(slug.replace(/[-_]+/g, ' '));
}

function qualifyLibertyVillageToronto(title) {
  const cleaned = String(title ?? '').trim();
  const qualified = !cleaned || /\btoronto\b/i.test(cleaned) ? cleaned
    : cleaned.replace(/\bliberty village\b(?!\s*[:;])/i, (place) => `${place}, Toronto`);
  return canonicalizeEmbeddedLocality(qualified);
}

// Only one embedded, explicitly qualified neighbourhood clause is equivalent
// to the unqualified editorial question. Leave malformed forms for admission
// to reject. Never rewrite existing queue rows, durable keys or fingerprints.
function canonicalizeEmbeddedLocality(title) {
  const places = [...title.matchAll(/\bliberty village\b/ig)].length;
  const cities = [...title.matchAll(/\btoronto\b/ig)].length;
  return places === 1 && cities === 1
    ? title.replace(/\b(liberty village)\s*,\s*toronto\b(?=\s+\w)/i, '$1') : title;
}

function normalizeDiscovery(discovery) {
  const title = String(discovery?.title ?? '').trim();
  if (!title) return discovery;
  if (discovery.kind === 'seo' && discovery.source === 'implicit-discovery' && !/\bliberty village\b/i.test(title)) {
    return { ...discovery, title: /\btoronto\b/i.test(title) ? `${title} (Liberty Village)` : `${title} in Liberty Village, Toronto` };
  }
  if (discovery.source === 'gsc') {
    const editorial = gscEditorialTitle(title);
    return editorial ? { ...discovery, title: editorial } : null;
  }
  if (discovery.source === 'serpapi') {
    return { ...discovery, title: qualifyLibertyVillageToronto(title) };
  }
  return discovery;
}

// Analytics queries are intent signals, not ready-to-publish titles. Keep a
// bounded set of useful directory-backed themes; brand/navigation lookups such
// as "Jukebox Print Toronto" must not poison an entire discovery submission.
export function gscEditorialTitle(query) {
  const text = String(query ?? '').toLowerCase().replace(/\bliberty village\b|\btoronto\b/g, ' ').replace(/\s+/g, ' ').trim();
  const themes = [
    [/\bhappy hour\b/, 'Happy hour directory guide'],
    [/\bpatios?\b/, 'Patio directory guide'],
    [/\bbrunch\b/, 'Brunch directory guide'],
    [/\b(?:coffee|cafes?)\b/, 'Coffee shop directory guide'],
    [/\b(?:gyms?|fitness)\b/, 'Gym directory guide'],
    [/\b(?:restaurants?|dining)\b/, 'Restaurant directory guide'],
    [/\b(?:bakeries|bakery)\b/, 'Bakery directory guide'],
    [/\b(?:hair salons?|haircuts?)\b/, 'Hair salon directory guide'],
  ];
  // A bare category or category question is useful; a brand + category is a
  // navigational lookup and stays out. Never imply current prices or hours.
  const residual = text.replace(/\b(?:best|good|cheap|near|me|in|the|a|an|what|where|are|is|can|i|find|which|open|now|for|with|and|to|of|happy|hour|patios?|brunch|coffee|shops?|cafes?|gyms?|fitness|restaurants?|dining|bakeries|bakery|hair|salons?|haircuts?|stadium)\b/g, '').replace(/[^a-z0-9]/g, '');
  const found = !residual && themes.find(([pattern]) => pattern.test(text));
  if (found) return `${found[1]} in Liberty Village, Toronto`;
  const raw = String(query ?? '').replace(/\s+/g, ' ').trim();
  if (!/\bliberty village\b/i.test(raw) || !/\b(?:what|how|is|are|where|best|things|near|guide|cost|worth)\b/i.test(raw)) return null;
  const subject = raw.toLowerCase().replace(/\bliberty village\b|\btoronto\b|\b(?:what|how|is|are|where|best|things|near|guide|cost|worth|about|in|the|a|an|to|of)\b/g, '').replace(/[^a-z0-9]/g, '');
  if (!subject) return null;
  // Preserve complete question wording. Only a few bounded search fragments
  // have templates; rejecting an unfamiliar fragment beats inventing grammar.
  let question = /^(?:what|how|is|are|where)\b/i.test(raw) ? raw : null;
  const nearby = /^(dentists?|hotels|bars|food|parking)\s+near\s+(liberty village(?:\s*,?\s*toronto)?)$/i.exec(raw);
  if (!question && nearby) question = `Where near ${nearby[2]} can I find ${nearby[1].toLowerCase() === 'dentist' ? 'a ' : ''}${nearby[1]}`;
  const best = /^best (breakfast|condo buildings)(?: in)? (liberty village(?:\s*,?\s*toronto)?)$/i.exec(raw);
  if (!question && best) question = best[1].toLowerCase() === 'breakfast'
    ? `Where in ${best[2]} can I get the best breakfast` : `What are the best condo buildings in ${best[2]}`;
  const membership = /^(.+\bliberty village(?:\s*,?\s*toronto)?) membership cost$/i.exec(raw);
  if (!question && membership) question = `What does ${/^[aeiou]/i.test(membership[1]) ? 'an' : 'a'} ${membership[1]} membership cost`;
  if (!question) return null;
  return qualifyLibertyVillageToronto(titleFromQuery(question.replace(/[?!.,:;]+$/, ''))) + '?';
}

export function intentFingerprint(title) {
  const tokens = String(title ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const normalized = tokens.join(' ');
  // Deliberately narrow: these were the overlapping evaluative results in PR #115.
  if (/^is liberty village(?: toronto)? (?:a good area|worth it)$/.test(normalized)) {
    return 'is liberty village good area toronto';
  }
  return tokens.filter((token) => !['a', 'an', 'the', 'in', 'of', 'for'].includes(token)).sort().join(' ');
}

function liveBusiness(record) {
  return record && record.live !== false && record.unpublished !== true
    && (record.live === true || Number(record.liveRev ?? record.live_rev ?? record.rev) > 0
      || (record.slug && record.name && record.live == null && record.liveRev == null && record.live_rev == null))
    && typeof (record.id ?? record.slug ?? record.key) === 'string';
}
function businessId(record) { return record.id ?? record.slug ?? record.key; }
function verbatimFacts(record) {
  return ['address', 'hours', 'phone', 'website', 'description'].flatMap((field) => {
    const value = record[field];
    return typeof value === 'string' && value.trim() ? [{ field, value: value.trim() }] : [];
  });
}
const PREMISES = [
  { pattern: /\b(?:pet|dog)[ -]?friendly\b/i, evidence: /\b(?:pet|dog)[ -]?friendly\b/i },
  { pattern: /\bhappy hours?\b/i, evidence: /\bhappy hours?\b/i },
  { pattern: /\bpatios?\b/i, evidence: /\bpatios?\b/i },
  { pattern: /\b(?:late[ -]?night|open late)\b/i, evidence: /\b(?:late[ -]?night|open late)\b/i },
  { pattern: /\bbrunch\b/i, evidence: /\bbrunch\b/i },
];
const OUTSIDE_PLACES = /\b(?:Parkdale|Queen West|King West|Kensington Market|The Annex|Yorkville|Leslieville|Roncesvalles|Scarborough|Mississauga|Etobicoke|Vaughan|Hamilton|Ottawa)\b/i;
const TRAILING_GEO = /^(.*?)(?:\s+in)?\s+Liberty Village(?:\s*,\s*|\s+)Toronto([?!.,:;]*)$/i;
function groundingFingerprint(title) {
  const special = intentFingerprint(title);
  if (special === 'is liberty village good area toronto') return special;
  const withoutLocality = String(title).replace(/\bliberty village\b/ig, ' ').replace(/\btoronto\b/ig, ' ');
  return intentFingerprint(withoutLocality);
}

export function checkTopicGroundability({ title, kind, businesses = [], livePosts = [], services = [], guides = [], redirects = [], consumedFingerprints = [] } = {}) {
  const cleaned = String(title ?? '').replace(/\s+/g, ' ').trim();
  const canonical = canonicalizeEmbeddedLocality(cleaned);
  const suffix = canonical.match(TRAILING_GEO);
  const editorialTitle = suffix ? `${suffix[1].trim()}${suffix[2]}` : canonical;
  const fingerprint = groundingFingerprint(editorialTitle);
  const reject = (reason) => ({ ok: false, reason, fingerprint, editorialTitle, supportingRecordIds: [] });
  if (!cleaned || kind !== 'blog') return reject('invalid topic');
  const placeCount = [...cleaned.matchAll(/\bliberty village\b/ig)].length;
  if (!editorialTitle || /^liberty village[?!.,:;]*$/i.test(editorialTitle) || placeCount > 1 || /\btoronto\s+toronto\b/i.test(cleaned)
    || /\bliberty village\s*,?\s*toronto\b/i.test(editorialTitle)
    || /\btoronto\s+liberty village\b/i.test(editorialTitle)) return reject('malformed geo suffix');
  // Business records cannot establish a household's cost of living.
  if (/\b(?:cost of living|costs? to live|expensive (?:is it )?to live)\b/i.test(editorialTitle)) return reject('insufficient-directory-evidence');
  if (OUTSIDE_PLACES.test(editorialTitle)) return reject('outside Liberty Village');
  // Directory facts cannot establish an event's occurrence or date. Those
  // premises belong to the official-evidence news path, never this blog lane.
  if (/\b(?:events?|festivals?|concerts?|parades?|fireworks|christmas market)\b/i.test(editorialTitle)) return reject('unsupported event premise');
  if (/\b(?:login|log in|hours|menu|phone|telephone|contact)\b/i.test(editorialTitle)
    && (businesses ?? []).some((record) => liveBusiness(record) && editorialTitle.toLowerCase().includes(String(record.name ?? '').toLowerCase()))) return reject('branded navigation');
  if (existingIntentPage(editorialTitle, primaryIntentPages({ publishedPosts: livePosts, services, guides, redirects }))) return reject('duplicate intent');
  const postFingerprints = (livePosts ?? []).flatMap((post) => [post?.title, post?.slug?.replace(/-/g, ' ')]
    .filter(Boolean).map(groundingFingerprint));
  if ([...postFingerprints, ...consumedFingerprints].includes(fingerprint)
    || consumedFingerprints.includes(intentFingerprint(cleaned))
    || consumedFingerprints.some((value) => existingIntentKeys(value).some((key) => existingIntentKeys(editorialTitle).includes(key)))) return reject('duplicate intent');
  const premises = PREMISES.filter((entry) => entry.pattern.test(editorialTitle));
  if (!premises.length) return { ok: true, reason: 'groundable', fingerprint, editorialTitle, supportingRecordIds: [] };
  const supportingRecordIds = [...new Set((businesses ?? []).filter(liveBusiness)
    .filter((record) => {
      const fields = [record.description, record.hours, record.policy, record.proTip, ...(Array.isArray(record.tags) ? record.tags : [])];
      return premises.every((premise) => fields.some((value) => typeof value === 'string' && premise.evidence.test(value)));
    }).map(businessId))].sort();
  if (supportingRecordIds.length < 2) return reject('unsupported operational premise');
  return { ok: true, reason: 'groundable', fingerprint, editorialTitle, supportingRecordIds };
}

export function topicRetirementReason(entry, { queue = [], businesses = [], publishedPosts = [], services = [], guides = [], redirects = [], consumedFingerprints = [] } = {}) {
  if (entry?.kind !== 'blog' || topicSupplyMetadata(entry).retired) return null;
  const check = (extra) => checkTopicGroundability({ title: entry.title, kind: 'blog', ...extra });
  if (check({ consumedFingerprints }).reason === 'duplicate intent') return 'consumed';
  if (check({ livePosts: publishedPosts, services, guides, redirects }).reason === 'duplicate intent') return 'duplicate';
  const keys = new Set(existingIntentKeys(entry.title));
  if (queue.some((other) => other?.kind === 'blog' && typeof other.key === 'string' && other.key < entry.key && !topicSupplyMetadata(other).retired
    && !topicSupplyMetadata(other).window && !topicSupplyMetadata(entry).window
    && existingIntentKeys(other.title).some((key) => keys.has(key)) && checkTopicGroundability({ title: other.title, kind: 'blog', businesses }).ok)) return 'duplicate';
  return null;
}

export function validTopicRetirement(original, next, inventory = {}) {
  return isTopicRetirementUpdate(original, next)
    && topicSupplyMetadata(next).retired.reason === topicRetirementReason(original, inventory);
}

export function evaluateTopicEligibility(entry, { businesses = [], publishedPosts = [], services = [], guides = [], redirects = [], consumedFingerprints = [], now = new Date() } = {}) {
  if (topicSupplyMetadata(entry).retired) return { ok: false, reason: 'retired intent' };
  const window = topicSupplyMetadata(entry).window;
  if (window) {
    const day = new Date(now).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(window.from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(window.through ?? '') || window.from > window.through) return { ok: false, reason: 'invalid seasonal window' };
    if (day < window.from || day > window.through) return { ok: false, reason: 'outside seasonal window' };
  }
  const ground = checkTopicGroundability({ title: entry?.title, kind: entry?.kind, businesses, livePosts: publishedPosts, services, guides, redirects, consumedFingerprints });
  if (!ground.ok) return ground;
  const built = buildSourcePack({ topic: ground.editorialTitle, businesses: businesses.filter(liveBusiness), posts: publishedPosts, services, topics: guides, now });
  return built.ok ? { ...ground, pack: built.pack, seasonal: Boolean(window) } : { ...ground, ok: false, reason: built.reason };
}

export function topicSupplyHealth(normal, { complete = true } = {}) {
  const saturated = normal >= SUPPLY.target;
  return { normal, complete, saturated, normalLabel: saturated ? '≥16' : complete ? String(normal) : 'unavailable',
    weeksLabel: saturated ? '≥8' : complete ? String(normal / 2) : 'unavailable',
    targetMet: saturated, low: complete ? normal < SUPPLY.lowWater : null,
    shortfall: complete ? Math.max(0, SUPPLY.target - normal) : null };
}

export function reserveGuideEligibility({ businesses = [] } = {}) {
  const distinct = new Map();
  for (const record of businesses ?? []) {
    if (!liveBusiness(record)) continue;
    const id = businessId(record);
    if (!distinct.has(id)) distinct.set(id, record);
  }
  const facts = [...distinct].flatMap(([recordId, record]) => verbatimFacts(record)
    .map(({ field, value }) => ({ recordId, field, value })));
  return { ok: distinct.size >= 3 && facts.length >= 6, recordIds: [...distinct.keys()], facts };
}

function neverEcho(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';
}

export function rankTopicCandidates(candidates, weights = []) {
  return candidates.map((entry) => {
    const hints = { ...growthHints(entry), ...(entry.growth ?? {}) };
    const actionKind = hints.actionKind ?? (entry.kind === 'seo' ? 'refresh' : 'new_post');
    const actionType = hints.actionType ?? (actionKind === 'new_post' ? 'new' : 'refresh');
    const pageType = hints.pageType ?? 'blog';
    const queryType = hints.queryType ?? 'local-intent';
    const learned = weights.find((w) => w.actionKind === actionKind
      && (w.actionType ?? (w.actionKind === 'new_post' ? 'new' : 'refresh')) === actionType
      && w.pageType === pageType && w.queryType === queryType)?.weight ?? 1;
    const impressions = Math.max(0, Number(hints.impressions) || 0);
    const poorPosition = Math.min(3, Math.max(0.1, (Number(hints.position) || 30) / 10));
    const rising = Math.max(0, Math.min(3, Number(hints.impressionGrowth) || 0));
    const local = /liberty village/i.test(hints.targetQuery ?? entry.title) ? 1.25 : 1;
    const score = (1 + Math.log1p(impressions)) * poorPosition * (hints.noMatchingPage ? 1.5 : 1) * (1 + rising) * local * learned;
    return { ...entry, growth: { ...hints, actionKind, actionType, pageType, queryType, score, learnedWeight: learned } };
  }).sort((a, b) => b.growth.score - a.growth.score || String(a.title).localeCompare(String(b.title)));
}

export function localEvidenceHints(entry, businesses = [], { publishedPosts = [], services = [], guides = [], now = new Date() } = {}) {
  let sources;
  let candidates = businesses.filter(liveBusiness);
  if (entry.kind === 'seo') {
    const hints = { ...growthHints(entry), ...entry.growth };
    if (typeof hints.url !== 'string' || !hints.url || OUTSIDE_PLACES.test(entry.title)) return [];
    const page = pageFromUrl(hints.url);
    if (!page) return [];
    const records = { posts: publishedPosts, topics: guides, services, businesses }[page.dataset];
    const target = records?.find(record => record?.slug === page.slug && record.live !== false && record.unpublished !== true && record.draft !== true
      && (record.liveRev ?? record.live_rev ?? 1) > 0);
    if (!target) return [];
    const targetKeys = [target.slug.replace(/-/g, ' '), refreshBindingRecord(target, page.dataset).title].flatMap(existingIntentKeys);
    if (!existingIntentKeys(entry.title).some(key => targetKeys.includes(key))) return [];
    // Slug keywords alone can match incidental mentions on unrelated listings.
    if (page.dataset === 'services') {
      candidates = candidates.filter(record => record.category === target.slug);
    } else if (page.dataset === 'businesses') {
      const facts = verbatimFacts(target);
      if (!facts.length) return [];
      sources = [{ id: target.slug, name: target.name, provenance: { dataset: 'businesses', recordSlug: target.slug, capturedAt: iso(now) },
        claims: facts.map(({ field, value }) => ({ field, verbatim: value })) }];
    } else if (!directoryTopicPremises(entry.title).length) {
      candidates = extractReferencedBusinesses(target, candidates);
    }
  }
  if (!sources) {
    const built = buildSourcePack({ topic: entry.title, businesses: candidates, now });
    if (!built.ok || !built.pack.sources.some(source => source.claims.length)) return [];
    sources = built.pack.sources;
  }
  return evidenceFromSources(sources, businesses);
}

function evidenceFromSources(sources, businesses) {
  return sources.slice(0, 5).map(source => {
    const record = businesses.find(record => record.slug === source.id);
    return { recordId: source.id, name: source.name, provenance: source.provenance,
      facts: source.claims.map(({ field, verbatim }) => ({ field, value: verbatim })),
      // Only paths already supported by images.mjs; the submit gate still proves the bytes.
      ...(typeof record?.image === 'string' && /^\/(?:images|media)\//.test(record.image) ? { photo: record.image } : {}),
    };
  });
}

export function candidatesFromGsc(current, previous = [], { publishedPosts = [], candidateRows = current } = {}) {
  const aggregate = (rows) => {
    const byQuery = new Map();
    for (const row of rows) {
      const query = row.query ?? row.keys?.[1] ?? row.keys?.[0];
      if (!query) continue;
      const prior = byQuery.get(query) ?? { query, clicks: 0, impressions: 0, weightedPosition: 0 };
      prior.clicks += Number(row.clicks) || 0;
      prior.impressions += Number(row.impressions) || 0;
      prior.weightedPosition += (Number(row.position) || 0) * (Number(row.impressions) || 0);
      byQuery.set(query, prior);
    }
    return [...byQuery.values()].map((row) => ({ ...row, position: row.impressions ? row.weightedPosition / row.impressions : null }));
  };
  const previousByQuery = new Map(aggregate(previous).map((r) => [r.query, r]));
  const currentByQuery = new Map(aggregate(current).map((r) => [r.query, r]));
  return aggregate(candidateRows).flatMap((row) => {
    const title = gscEditorialTitle(row.query);
    if (!title || row.impressions <= 0) return [];
    const old = previousByQuery.get(row.query)?.impressions ?? 0;
    const weeklyImpressions = currentByQuery.get(row.query)?.impressions ?? 0;
    const growth = old > 0 ? (weeklyImpressions - old) / old : weeklyImpressions > 0 ? 1 : 0;
    const noMatchingPage = !publishedTitles(publishedPosts).some((t) => existingNearKeys(t).includes(nearDuplicateKey(title)));
    return [{ kind: 'blog', title: row.query, source: 'gsc',
      rationale: `GSC demand (${row.clicks} clicks, ${row.impressions} impressions, position ${row.position?.toFixed(1) ?? 'unknown'})`,
      growth: { targetQuery: row.query, clicks: row.clicks, impressions: row.impressions, position: row.position,
        impressionGrowth: growth, noMatchingPage, queryType: /liberty village/i.test(row.query) ? 'local-intent' : 'informational', pageType: 'blog', actionKind: 'new_post' },
    }];
  });
}

async function discoverFromGsc({ now, publishedPosts }) {
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error('GSC credential missing');
  try {
    const { fetchGscRows, lastFullWeek } = await import('../content/ledger.mjs');
    const week = lastFullWeek(now);
    const previousNow = new Date(new Date(now).getTime() - 7 * 24 * HOUR_MS);
    const window = { start: new Date(new Date(`${week.end}T00:00:00Z`).getTime() - 27 * 24 * HOUR_MS).toISOString().slice(0, 10), end: week.end };
    const [current, previous, candidateRows] = await Promise.all([
      fetchGscRows({ ...week, dimensions: ['page', 'query'] }),
      fetchGscRows({ ...lastFullWeek(previousNow), dimensions: ['page', 'query'] }),
      fetchGscRows({ ...window, dimensions: ['page', 'query'] }),
    ]);
    return candidatesFromGsc(current, previous, { publishedPosts, candidateRows });
  } catch {
    throw new Error('GSC demand unavailable');
  }
}

async function discoverFromPosthog() {
  const token = neverEcho('POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE');
  if (!token) return [];
  try {
    const { POSTHOG_PROJECT_ID, PRODUCTION_HOSTNAME, REPORT_TIMEZONE, buildWeeklyWindows } = await import('../lib/growth-report.mjs');
    const { buildPosthogLandingQuery } = await import('../generate-weekly-growth-report.mjs');
    const windows = buildWeeklyWindows({ now: new Date() });
    const window = windows.at(-1);
    const query = buildPosthogLandingQuery(window);
    const response = await fetch(`https://us.posthog.com/api/projects/${POSTHOG_PROJECT_ID}/query/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      console.warn(`topic discovery: PostHog source failed: HTTP ${response.status}`);
      return [];
    }
    const payload = await response.json();
    const rows = Array.isArray(payload?.results) ? payload.results : [];
    return rows.slice(0, 5).map((row) => ({
      kind: 'seo',
      title: titleFromPath(row[0]),
      source: 'implicit-discovery',
      rationale: `PostHog production landing on ${PRODUCTION_HOSTNAME} (${REPORT_TIMEZONE}): ${row[0]} (${row[1]} organic landings)`,
      growth: { actionKind: 'refresh', pageType: String(row[0]).startsWith('/guide/') ? 'guide' : String(row[0]).startsWith('/directory/') ? 'directory' : 'blog', queryType: 'local-intent', url: `https://${PRODUCTION_HOSTNAME}${row[0]}` },
    })).filter((entry) => entry.title);
  } catch {
    console.warn('topic discovery: PostHog source failed (details withheld)');
    return [];
  }
}

// SerpApi's People Also Ask results drift across similarly named places. Keep
// this source deterministic and conservative: only questions that name the
// neighbourhood explicitly may enter the queue. GSC and PostHog use their own
// source paths and are intentionally unaffected by this filter.
export function buildSerpApiPaaEntries(questions, query) {
  return (Array.isArray(questions) ? questions : []).flatMap((item) => {
    const raw = String(item?.question ?? '').replace(/\s+/g, ' ').trim();
    if (!/\bliberty village\b/i.test(raw)) return [];
    const titled = titleFromQuery(raw);
    const title = qualifyLibertyVillageToronto(titled);
    return title ? [{
      kind: 'blog',
      title,
      source: 'serpapi',
      rationale: `People Also Ask cluster for "${query}"`,
    }] : [];
  }).slice(0, 3);
}

async function discoverFromSerpApi() {
  const key = neverEcho('SERPAPI_API_KEY');
  if (!key) return [];
  const found = [];
  for (const query of SERPAPI_QUERIES) {
    try {
      const url = new URL('https://serpapi.com/search.json');
      url.searchParams.set('engine', 'google');
      url.searchParams.set('q', query);
      url.searchParams.set('api_key', key);
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) continue;
      const payload = await response.json();
      const questions = Array.isArray(payload?.related_questions) ? payload.related_questions : [];
      found.push(...buildSerpApiPaaEntries(questions, query));
    } catch {
      // Source-local failure must not halt the other discovery lanes.
    }
  }
  return found.slice(0, 8);
}

export function directoryTopicCandidates({ businesses = [], services = [], now = new Date(), seasonal = false, gscStatus = 'available' } = {}) {
  const year = new Date(now).getUTCFullYear();
  return (seasonal ? SEASONAL_PROMPTS : DIRECTORY_FACETS).flatMap((facet) => {
    const title = `${facet.label} in Liberty Village, Toronto`;
    const built = buildSourcePack({ topic: title, businesses: businesses.filter(liveBusiness), now });
    if (!built.ok) return [];
    const records = built.pack.sources.map(source => businesses.find(record => record.slug === source.id));
    const category = services.find((service) => records.some((record) => record.category === service.slug));
    const window = seasonal ? { from: `${year}-${facet.from}`, through: `${year}-${facet.through}` } : null;
    const day = new Date(now).toISOString().slice(0, 10);
    if (window && (day < window.from || day > window.through)) return [];
    return [{ kind: 'blog', title,
      source: gscStatus === 'available' ? seasonal ? 'verified-seasonal-directory' : 'verified-directory' : 'verified-directory-fallback',
      rationale: `Verified directory facts${category ? ` via /best/${category.slug}` : ''}; ${records.length} matching records. GSC ${gscStatus}.`,
      growth: { supply: { origin: seasonal ? 'seasonal-directory' : 'directory-facts', gscStatus, ...(window ? { window } : {}) } } }];
  });
}

export async function discoverTopics({ blogOnly = false, now = new Date(), publishedPosts = loadPublishedPosts(), businesses, services = [], guides = loadPublishedPosts(path.join(path.dirname(queuePath()), 'topics.json')), weights,
  gscDiscover = discoverFromGsc, posthogDiscover = discoverFromPosthog, serpDiscover = discoverFromSerpApi, onSourceStatus = () => {} } = {}) {
  const addedAt = iso(now);
  if (!businesses) {
    try { businesses = JSON.parse(fs.readFileSync(path.join(path.dirname(queuePath()), 'businesses.json'), 'utf8')); }
    catch { businesses = []; }
  }
  if (!weights && !process.env.CONTENT_DATABASE_URL) weights = [];
  if (!weights) {
    let db;
    try {
      const { openDb } = await import('../content/db.mjs');
      const { actionWeights } = await import('../content/ledger.mjs');
      db = await openDb();
      weights = await actionWeights(db);
    } catch { weights = []; console.warn('topic discovery: learning weights unavailable; using neutral weights'); }
    finally { if (db) await db.close(); }
  }
  let gsc = [], gscStatus = 'available';
  try { gsc = await gscDiscover({ now, publishedPosts }); }
  catch { gscStatus = 'unavailable'; console.warn('topic discovery: GSC source failed: demand unavailable; verified directory fallback only'); }
  onSourceStatus({ gsc: gscStatus, fallback: gscStatus === 'unavailable' ? 'verified-directory' : null });
  // The existing googleapis path supplies weekly page/query rows. The digest's
  // treg adapter returns top-ten aggregate totals, so is not a substitute for
  // these demand windows. No VM/Mac execution adapter is imported here.
  const directory = directoryTopicCandidates({ businesses, services, now, gscStatus });
  const seasonal = directoryTopicCandidates({ businesses, services, now, seasonal: true, gscStatus });
  const [posthog, serp] = await Promise.all([blogOnly ? [] : posthogDiscover(), serpDiscover()]);
  return [gsc, directory, seasonal, posthog, serp].flatMap((group) => rankTopicCandidates(group, weights)).flatMap(({ growth, ...entry }) => {
    if (blogOnly && entry.kind !== 'blog') return [];
    const editorial = normalizeDiscovery(entry);
    if (!editorial) return [];
    const localEvidence = localEvidenceHints({ ...editorial, growth }, businesses, { publishedPosts, services, guides, now });
    if (!localEvidence.length) return [];
    return [{ ...entry, addedAt, rationale: entry.rationale + GROWTH_HINT + JSON.stringify({ ...growth, localEvidence }) }];
  });
}

// Discovery-only near-duplicate key: paraphrased questions such as "Is Liberty
// Village a nice area?" and "...a good place to live?" are one search intent and
// the gate rejects a submission that carries both. Kept separate from
// intentFingerprint, whose values are stored as consumed cadence intents.
const NEAR_DUP_STOPWORDS = new Set(['a', 'an', 'the', 'in', 'of', 'for', 'to', 'on', 'at', 'is', 'are', 'it', 'its', 'there',
  'some', 'what', 'which', 'how', 'do', 'does', 'can', 'i', 'you', 'considered', 'really', 'actually', 'liberty', 'village', 'toronto']);
// A question built only from these words asks "is it a good place to live?" when
// it names residence (live, neighbourhood...) or judges the place (nice, good...).
// Ranking words alone ("best places", "best area") are recommendations, not
// livability; anything else (safe, families, rent, eat, visit...) keeps its intent.
const LIVABILITY_JUDGEMENT = new Set(['nice', 'good', 'great', 'decent', 'bad', 'worth']);
const LIVABILITY_RESIDENCE = new Set(['live', 'living', 'neighbourhood', 'neighborhood', 'community']);
const LIVABILITY_WORDS = new Set([...LIVABILITY_JUDGEMENT, ...LIVABILITY_RESIDENCE, 'best', 'ideal', 'top', 'place', 'area']);

export function nearDuplicateKey(title) {
  const text = (String(title ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' ')
    .replace(/\bfamous\b/g, 'known')
    .replace(/\b(?:(?:fun|cool|best) )?things to do\b|\bto do\b/g, 'todo');
  const tokens = [...new Set(text.split(' ')
    .filter((token) => token && !NEAR_DUP_STOPWORDS.has(token))
    .map((token) => (token.length > 3 && token.endsWith('s') && !token.endsWith('ss') ? token.slice(0, -1) : token)))];
  if (tokens.length && tokens.every((token) => LIVABILITY_WORDS.has(token))
    && tokens.some((token) => LIVABILITY_JUDGEMENT.has(token) || LIVABILITY_RESIDENCE.has(token))) return 'livability';
  return tokens.sort().join(' ');
}

// Stored GSC titles are raw queries ("Liberty Village Happy Hour"); incoming GSC
// discoveries are their editorial form. Key existing titles both ways.
function existingNearKeys(title) {
  const editorial = gscEditorialTitle(title);
  return editorial ? [nearDuplicateKey(title), nearDuplicateKey(editorial)] : [nearDuplicateKey(title)];
}

function publishedTitles(posts) {
  return (Array.isArray(posts) ? posts : []).flatMap((post) => [post?.title, post?.slug?.replace(/-/g, ' ')]).filter(Boolean);
}

export function loadPublishedPosts(filePath = path.join(path.dirname(queuePath()), 'posts.json')) {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// Separate from #216's paraphrase key: editorial wrappers and singular/plural
// business names must not create a new URL for an already served local intent.
const PRIMARY_INTENT_STOPWORDS = new Set('a an and are at best by complete directory find for guide guides how in is of on our review reviews the to top toronto updated what where which with your neighbourhood neighborhood'.split(' '));
function primaryIntentKey(value) {
  let text = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const area = (text.match(OUTSIDE_PLACES)?.[0] ?? 'liberty village').toLowerCase().replace(/\s+/g, '-');
  text = text.replace(OUTSIDE_PLACES, ' ').replace(/\bliberty village\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\b\d+\s+(?:best|top)\b|\b(?:best|top)\s+\d+\b/g, ' ')
    .replace(/\b(?:dental(?:\s+(?:care|clinics?))?|dentistry|dentists?)\b/g, ' dentist ')
    .replace(/\bcoffee\s+shops?\b|\bcafes?\b/g, ' coffee ');
  if (/\bdentist\b/.test(text)) text = text.replace(/\bclinics?\b/g, ' ');
  const words = [...new Set(text.split(/\s+/).filter((word) => word && !PRIMARY_INTENT_STOPWORDS.has(word))
    .map((word) => word.endsWith('ies') ? `${word.slice(0, -3)}y`
      : word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word))].sort();
  return words.length ? `${area}|${words.join(' ')}` : '';
}

// Add bounded aliases alongside the original keys, preserving all existing
// rejections. Keep cuisine, occasion, location and address qualifiers in the key.
function aliasedIntentKey(value) {
  let text = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  // Naming questions share the history guide; retain subject and event qualifiers.
  text = text.replace(/\b(?:why is it called|history of|origin of the name|named after)\b/g, ' history ');
  // Visitor stays share the where-to-stay guide; retain any trip qualifiers.
  text = text.replace(/\b(?:(?:good )?places? to stay|where to stay|stay in)\b/g, ' stay ');
  if (/\b(?:restaurants?|eat|food|dining)\b/.test(text)) {
    text = text.replace(/\bplaces? to eat\b|\b(?:restaurants?|eat|food|dining)\b/g, ' restaurant ')
      .replace(/\b(?:locals?|actually|definitive|insider|s)\b/g, ' ');
  }
  text = text.replace(/\bgreen p(?: parking)?\b/g, ' parking ')
    .replace(/\bgoodlife(?: fitness)?\b/g, ' goodlife ')
    .replace(/\bjukebox printing\b/g, ' jukebox print ');
  if (/\bjukebox print\b/.test(text)) text = text.replace(/\bprinting\b/g, ' print ');
  if (/\bgoodlife\b/.test(text)) text = text.replace(/\b(?:honest|prices|hours)\b/g, ' ');
  return primaryIntentKey(text);
}

export function existingIntentKeys(value) {
  const primary = primaryIntentKey(value);
  const near = nearDuplicateKey(value);
  const aliased = aliasedIntentKey(value);
  return [primary, near && `near:${near}`, aliased && `alias:${aliased}`].filter(Boolean);
}

function existingIntentPage(title, pages) {
  return existingIntentKeys(title).map((key) => pages.get(key)).find(Boolean);
}

// Additional GSC coverage keys use the same live category/guide/post inventory
// and primary aliases. Only generic local lookup modifiers are discarded;
// emergency, cuisine, occasion, outside-area and other qualifiers survive.
function gscCoverageKey(value) {
  const text = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')
    .replace(/\bcan i (?:find|get)\b/g, ' ')
    .replace(/\bnear\s+(?=liberty village\b)/g, 'in ')
    .replace(/\bnear me\b/g, ' ')
    .replace(/\b(?:hotels?|where to stay)\b/g, ' stay ')
    .replace(/\bsafe\b/g, ' safety ')
    .replace(/\b(?:breakfast|brunch)(?: spots?)?\b/g, ' brunch ');
  const key = aliasedIntentKey(text);
  return key.replace(/\|good investment$/, '|condo investment').replace(/\|building condo$/, '|condo building');
}

function gscEditorialCoverageKeys(record) {
  const identity = [record.slug, record.title, record.name].filter(Boolean).join(' ').replace(/-/g, ' ');
  if (!/\bcondos?\b/i.test(identity)) return [];
  const metadata = [identity, record.description, record.answerBlock, ...(Array.isArray(record.keyTakeaways) ? record.keyTakeaways : [])].join(' ');
  const area = primaryIntentKey(identity).split('|')[0];
  return [
    /\b(?:market|buying|investment|investors?)\b/i.test(metadata) && `gsc:${area}|condo investment`,
    /\b(?:best|top|which) buildings\b/i.test(metadata) && `gsc:${area}|condo building`,
  ].filter(Boolean);
}

function existingGscIntentPage(query, pages) {
  return [query, gscEditorialTitle(query)].filter(Boolean).map(value => {
    const coverage = gscCoverageKey(value);
    return existingIntentPage(value, pages) || (coverage && pages.get(`gsc:${coverage}`));
  }).find(Boolean);
}

export function gscServedPage(query, { services = [], guides = [], publishedPosts = [], redirects = [] } = {}) {
  return existingGscIntentPage(query, primaryIntentPages({ services, guides, publishedPosts, redirects })) ?? null;
}

function primaryIntentPages({ services, guides, publishedPosts, redirects = [] }) {
  const primary = new Map();
  // Directory category links resolve to /best/:service, not separate category URLs
  // (app/directory/page.tsx). Prefer that stable category page when several exist.
  // A listing supplies grounding facts; only editorial coverage serves a blog intent.
  for (const [route, records] of [['best', services], ['guide', guides], ['blog', publishedPosts]]) {
    for (const record of records) {
      if (!record || record.live === false || record.unpublished === true || record.draft === true
        || (record.liveRev ?? record.live_rev) != null && Number(record.liveRev ?? record.live_rev) <= 0
        || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(record.slug ?? '')) continue;
      for (const value of [record.slug, record.title, record.name, record.pluralName]) {
        const coverage = gscCoverageKey(value);
        for (const key of [...existingIntentKeys(value), ...(coverage ? [`gsc:${coverage}`] : [])]) {
          if (!primary.has(key)) primary.set(key, `/${route}/${record.slug}`);
        }
      }
      for (const key of gscEditorialCoverageKeys(record)) {
        if (!primary.has(key)) primary.set(key, `/${route}/${record.slug}`);
      }
    }
  }
  // Redirected URLs may no longer be present in the published export. Keep both
  // ends as existing intents so an old URL's topic cannot be regenerated.
  for (const redirect of redirects) {
    for (const url of [redirect.source, redirect.destination]) {
      const slug = /^\/(?:blog|guide|best|directory|vs)\/([a-z0-9-]+)$/.exec(url ?? '')?.[1];
      if (!slug) continue;
      for (const key of [...existingIntentKeys(slug), `gsc:${gscCoverageKey(slug)}`]) {
        if (!primary.has(key)) primary.set(key, redirect.destination);
      }
    }
  }
  return primary;
}

export async function appendDiscoveredTopics(queue, discoveries, { publishedPosts = [], services = [], guides = [], redirects = [], businesses = [],
  consumedFingerprints = [], occupiedFingerprints = [], now = new Date(), log = console.warn } = {}) {
  let next = structuredClone(queue ?? loadTopicQueue());
  const added = [];
  const retired = [];
  const rejected = {};
  const reject = (reason) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
  const inventory = { businesses, publishedPosts, services, guides, redirects, consumedFingerprints, now };
  // Keep at least sixteen admission slots in the existing 25-mutation batch.
  for (const entry of next.topics ?? []) {
    if (retired.length >= 9) break;
    const reason = topicRetirementReason(entry, { ...inventory, queue: next.topics });
    if (!reason) continue;
    const replacement = withTopicSupplyMetadata(entry, { retired: { reason, at: iso(now) } });
    next.topics[next.topics.indexOf(entry)] = replacement;
    retired.push(replacement);
  }
  const primaryPages = primaryIntentPages({ services, guides, publishedPosts, redirects });
  const eligibleQueue = (next.topics ?? []).filter((entry) => entry.kind !== 'blog' || evaluateTopicEligibility(entry, inventory).ok);
  // Submit checks titles across all kinds, including retired rows.
  const titleKey = title => String(title ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const seenTitles = new Set(next.topics.map(entry => titleKey(entry.title)));
  const seenIntents = new Set(eligibleQueue.map((entry) => (
    `${entry?.kind ?? ''}|${intentFingerprint(entry?.title)}`
  )));
  const seenNear = new Set([
    ...eligibleQueue.flatMap((entry) => existingNearKeys(entry?.title).map((key) => `${entry?.kind ?? ''}|${key}`)),
    ...publishedTitles(publishedPosts).flatMap((title) => existingNearKeys(title).map((key) => `blog|${key}`)),
  ]);
  const seenSemantic = new Set(eligibleQueue.filter((entry) => entry.kind === 'blog').flatMap((entry) => existingIntentKeys(entry.title)));
  for (const discovery of discoveries) {
    if (added.length + retired.length >= 25) break;
    const primary = discovery?.kind === 'blog' && (existingIntentPage(discovery.title, primaryPages)
      || discovery.source === 'gsc' && existingGscIntentPage(discovery.title, primaryPages));
    if (primary) {
      // The ledger records completed actions, not suggestions. There is no
      // suggestion writer in this branch: keep the existing URL and log the skip.
      log(`topic discovery: intent already served; keeping ${primary}`);
      reject('duplicate intent');
      continue;
    }
    let normalized = normalizeDiscovery(discovery);
    if (!normalized) { reject('invalid discovery'); continue; }
    let localEvidence;
    if (normalized.kind === 'blog') {
      const checked = evaluateTopicEligibility(normalized, { ...inventory, consumedFingerprints: [...consumedFingerprints, ...occupiedFingerprints] });
      if (!checked.ok) { reject(checked.reason); continue; }
      // Keep plain legacy rationales intact. Rebind generated hints to the actual admission pack.
      if (growthHints(normalized).localEvidence) localEvidence = evidenceFromSources(checked.pack.sources, businesses);
    } else if (normalized.kind === 'seo') {
      localEvidence = localEvidenceHints(normalized, businesses, inventory);
      if (!localEvidence.length) { reject('unsupported SEO target or evidence'); continue; }
    }
    if (localEvidence) {
      normalized = { ...normalized, rationale: String(normalized.rationale ?? '').split(GROWTH_HINT)[0] + GROWTH_HINT
        + JSON.stringify({ ...growthHints(normalized), ...normalized.growth, localEvidence }) };
    }
    const fingerprint = `${normalized?.kind ?? ''}|${intentFingerprint(normalized?.title)}`;
    const near = `${normalized?.kind ?? ''}|${nearDuplicateKey(normalized?.title)}`;
    const semantic = normalized.kind === 'blog' ? existingIntentKeys(normalized.title) : [];
    if (seenTitles.has(titleKey(normalized.title)) || seenIntents.has(fingerprint) || seenNear.has(near) || semantic.some((key) => seenSemantic.has(key))) { reject('duplicate queue intent'); continue; }
    seenIntents.add(fingerprint);
    seenNear.add(near);
    for (const key of semantic) seenSemantic.add(key);
    const result = appendTopic(next, normalized);
    next = result.queue;
    if (result.added) { seenTitles.add(titleKey(normalized.title)); added.push(result.entry); }
  }
  next.topics = [...next.topics].sort((a, b) => (Number(growthHints(b).score) || 0) - (Number(growthHints(a).score) || 0));
  return { queue: next, added, retired, rejected };
}

export async function discoveryIntentState(db, { now = new Date() } = {}) {
  const { consumedFingerprints, weekStartUtc } = await import('../content/cadence.mjs');
  const occupied = await consumedFingerprints(db, { target: db.target });
  const rows = (await db.query(`select intent_fingerprint,outcome,week_start_utc::text as week from content.cadence_attempts
    where target=$1 and lane='content' and (outcome in ('consumed','late-smoked') or week_start_utc=$2)`, [db.target, weekStartUtc(now)])).rows;
  return { consumedFingerprints: rows.filter((row) => ['consumed', 'late-smoked'].includes(row.outcome)).map((row) => row.intent_fingerprint),
    occupiedFingerprints: [...new Set([...occupied, ...rows.filter((row) => row.week === weekStartUtc(now)).map((row) => row.intent_fingerprint)])] };
}

function parseCli(argv) {
  const command = argv[2];
  const values = {};
  for (let i = 3; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const [key, inline] = argv[i].slice(2).split('=', 2);
    values[key] = inline ?? argv[++i];
  }
  return { command, values };
}

async function main() {
  const { command, values } = parseCli(process.argv);
  if (command === 'load') {
    process.stdout.write(`${JSON.stringify(loadTopicQueue(), null, 2)}\n`);
    return;
  }
  if (command === 'select' || command === 'resolve') {
    const kind = values.kind;
    if (!kind) throw new Error('missing --kind');
    const queue = hydrateQueue(loadTopicQueue(), emptyCandidateState(kind));
    const selected = selectEligibleTopic({ queue, state: emptyCandidateState(kind), kind, now: new Date() });
    writeOutput({
      kind,
      topic_key: selected?.key ?? '',
      topic_title: selected?.title ?? '',
      source: selected?.source ?? '',
      reason: selected ? 'next eligible topic' : 'no eligible topics',
    });
    return;
  }
  if (command === 'append') {
    const result = appendTopic(loadTopicQueue(), {
      kind: values.kind, title: values.title, source: values.source,
      rationale: values.rationale, branchPrefix: values['branch-prefix'],
    });
    saveTopicQueue(result.queue);
    writeOutput({ added: result.added ? 'true' : 'false', topic_key: result.key ?? '', reason: result.reason ?? '' });
    return;
  }
  if (command === 'discover') {
    if (Object.hasOwn(values, 'kind') && values.kind !== 'blog') throw new Error('expected --kind blog');
    const current = loadTopicQueue();
    // The trusted runner exports current LIVE DB records before this command.
    const dataDir = path.dirname(queuePath());
    const businesses = loadPublishedPosts(path.join(dataDir, 'businesses.json'));
    const services = loadPublishedPosts(path.join(dataDir, 'services.json'));
    const now = new Date();
    // Failure to read occupancy is unavailable supply, never a free intent.
    const { openDb } = await import('../content/db.mjs');
    const db = await openDb();
    let intents;
    try { intents = await discoveryIntentState(db, { now }); }
    finally { await db.close(); }
    const discoveries = await discoverTopics({ businesses, services, now, blogOnly: values.kind === 'blog' });
    const result = await appendDiscoveredTopics(current, discoveries, {
      publishedPosts: loadPublishedPosts(),
      businesses, services, now, ...intents,
      guides: loadPublishedPosts(path.join(dataDir, 'topics.json')),
      redirects: await siteRedirects(),
    });
    saveTopicQueue(result.queue);
    writeOutput({
      added: String(result.added.length),
      topic_keys: result.added.map((entry) => entry.key).join(','),
      retired: String(result.retired.length),
      rejected: JSON.stringify(result.rejected),
    });
    console.log(`Appended ${result.added.length} topic(s) to ${queuePath()}.`);
    return;
  }
  throw new Error(`unknown topic-queue command: ${String(command)}`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export { isTopicAbandoned };
