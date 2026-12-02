// Phase-B integration seam. Until runner.mjs imports this, these decisions are
// locally verified proposal behavior, not active runner notification behavior.
import { incidentKey } from './incidents.mjs';

const causes = new Map([
  ['cadence content deficit', 'blog-deficit'], ['gate blocked or rejected', 'gate-rejected'],
  ['cli-operation', 'cli-operation'], ['cli-timeout', 'cli-timeout'], ['invalid-json', 'invalid-json'],
  ['preflight-failed', 'preflight-failed'], ['no healthy news source', 'news-source-failed'],
  ['roundup-hold', 'roundup-held'],
]);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function runnerAlertPlan({ target, job, slot, edition = null, week = null, terminal = 'success', reason = null,
  cadenceMet = null, observedBlogs = null, newsStatus = null, errorCode = null, roundupHeld = false }) {
  const failure = terminal === 'failure' || Boolean(errorCode);
  const deficit = job === 'weekly-blog' && cadenceMet === false;
  const held = job === 'weekly-roundup' && roundupHeld;
  // Evidence-only daily no-post is an observed healthy terminal, not a page.
  if (job === 'news' && newsStatus === 'no_eligible_candidate' && !failure) return null;
  if (!failure && !deficit && !held) return null;
  const incident = { target, job, slot: held && edition ? edition : slot, stage: 'failure', code: 'technical-failure' };
  incidentKey(incident);
  const observed = job === 'weekly-blog' ? count(observedBlogs) : null;
  return { ...incident, week: /^\d{4}-W\d{2}$/.test(week ?? '') ? week : null,
    cause: held ? 'roundup-held' : deficit && !failure ? 'blog-deficit' : causes.get(reason) ?? 'technical-failure',
    observedBlogs: observed, remainingBlogs: observed == null ? null : Math.max(0, 2 - observed) };
}

export function runnerAlertDetails(plan) {
  incidentKey(plan);
  const cause = [...causes.values(), 'technical-failure'].includes(plan.cause) ? plan.cause : 'technical-failure';
  const observed = count(plan.observedBlogs);
  const progress = plan.job === 'weekly-blog'
    ? ` Blog output ${observed ?? 'unknown'}/2; remaining ${observed == null ? 'unknown' : Math.max(0, 2 - observed)}.` : '';
  const week = /^\d{4}-W\d{2}$/.test(plan.week ?? '') ? plan.week : 'unknown';
  return `Target ${plan.target}; job ${plan.job}; slot/edition ${plan.slot}; week ${week}; cause ${cause}.${progress} Owner: operator; inspect private run receipts and restore this slot.`;
}
