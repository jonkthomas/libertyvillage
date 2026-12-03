// Queue metadata shared by admission, review guards and legacy selectors.
// No I/O or discovery dependencies: policy/recovery must not import the planner.
import { isDeepStrictEqual } from 'node:util';

export const GROWTH_HINT = '\nGrowth hints: ';
export function growthHints(entry) {
  try { return JSON.parse(String(entry?.rationale ?? '').split(GROWTH_HINT)[1] ?? '{}'); }
  catch { return {}; }
}
export function topicSupplyMetadata(entry) {
  return growthHints(entry)?.supply ?? {};
}
export function withTopicSupplyMetadata(entry, supply) {
  const rationale = String(entry.rationale ?? '').split(GROWTH_HINT)[0];
  return { ...entry, rationale: rationale + GROWTH_HINT + JSON.stringify({ ...growthHints(entry), supply: { ...topicSupplyMetadata(entry), ...supply } }) };
}

// Shape only. The content submit/gate policy separately verifies the permanent
// consumed/duplicate reason against trusted inventory before accepting a write.
export function isTopicRetirementUpdate(original, next) {
  const retired = topicSupplyMetadata(next).retired;
  if (original?.kind !== 'blog' || Object.hasOwn(topicSupplyMetadata(original), 'retired') || !retired
    || Object.keys(retired).sort().join(',') !== 'at,reason'
    || !['duplicate', 'consumed'].includes(retired.reason) || typeof retired.at !== 'string'
    || !Number.isFinite(Date.parse(retired.at))) return false;
  return isDeepStrictEqual(next, withTopicSupplyMetadata(original, { retired }));
}
