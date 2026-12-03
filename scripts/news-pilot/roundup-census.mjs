/** Safe operator receipt. Source text, URLs, model errors and identifiers stay private. */
const REASONS = new Set([
  'below-minimum', 'no-core', 'already-published', 'writer-failed', 'reason-model-failed',
  'reason-failed', 'reason-budget', 'form-invalid', 'private-individual', 'duplicate',
  'duplicate-ambiguous', 'previously-covered', 'class-cap', 'concert-aggregate', 'cap',
  'unverifiable', 'weak-source', 'stale', 'concluded', 'outside-window', 'undated',
  'not-LV', 'not-news', 'risky', 'retrospective', 'record-missing', 'cross-record',
  'source-swapped', 'blocked', 'network', 'budget', 'empty', 'no-caption-date',
  'missing-token', 'missing-key', 'no-records', 'parse-error', 'robots-disallowed', 'no-watch-list',
  'paid-provider-disabled', 'paid-budget-unavailable',
]);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const code = (reason) => REASONS.has(reason) ? reason : 'other';
export function roundupReasonCounts(entries = []) {
  const counts = {};
  for (const entry of entries) {
    const key = code(typeof entry === 'string' ? entry : entry?.reason);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

export function summarizeRoundupCensus(result) {
  const census = result.census || {};
  const sources = [...Object.values(census.sources || {}), census.instagram, census.serper].filter(Boolean);
  const statuses = {};
  for (const source of sources) {
    const status = ['ok', 'unavailable', 'skipped', 'blocked', 'empty', 'no-records', 'parse-error', 'network', 'robots-disallowed', 'budget'].includes(source.status)
      ? source.status : /^http-[1-5]\d\d$/.test(source.status || '') ? 'http-error' : 'other';
    statuses[status] = (statuses[status] || 0) + 1;
  }
  return {
    editionId: result.isoWeek, slug: result.slug, decision: result.decision,
    published: result.published === true, technicalFailure: result.technicalFailure === true,
    noticeKey: result.decision === 'hold' ? `weekly-roundup:${result.isoWeek}:hold` : null,
    signalCount: count(census.signalCount), formCount: count(census.formCount), admitted: count(census.admitted),
    units: count(result.units), coreUnits: count(result.coreUnits), coreAnchorUnits: count(result.coreAnchorUnits),
    reasonCounts: roundupReasonCounts(result.reasons),
    exclusionCounts: roundupReasonCounts(census.excluded), sourceStatuses: statuses,
    sourceReasonCounts: roundupReasonCounts([
      ...sources.filter((source) => source.reason),
      ...sources.filter((source) => !source.reason && source.status !== 'ok' && source.status !== 'skipped')
        .map((source) => ({ reason: source.status })),
      ...(census.leads || []),
    ]),
  };
}
