// Runner failure/supply identity and public-safe notification details.
import { incidentKey } from './incidents.mjs';
import { isoWeekKey } from './stage-receipts.mjs';

const causes = new Map([
  ['cadence content deficit', 'blog-deficit'], ['gate blocked or rejected', 'gate-rejected'],
  ['cli-operation', 'cli-operation'], ['cli-timeout', 'cli-timeout'], ['invalid-json', 'invalid-json'],
  ['preflight-failed', 'preflight-failed'], ['no healthy news source', 'news-source-failed'],
  ['roundup-hold', 'roundup-held'],
  ['weekly content missed', 'blog-deficit'], ['cli-db-connect-timeout', 'cli-db-connect-timeout'],
  ['gate-model-unavailable', 'gate-model-unavailable'], ['cli-network', 'cli-network'],
  ['news model technical failure', 'news-source-failed'],
  ...['cli-server','cli-target','cli-permission','cli-schema','cli-database','cli-database-target',
    'cli-conflict','cli-validation','cli-claim','cli-state'].map(code=>[code,code]),
]);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const operations = new Set(['cadence','refresh','migrate','seed','submit','gate','prepare','release','held-close','held-expire','deploy','unpublish','rollback','gc-assets','reset','export','lookup','show','list','pending','stats','restore-snapshot','verify-parity','history','unknown-cli',
  ...['preflight','reserve-budget','reserve','renew','release','attempt','attach','outcome','count','consumed','unresolved','evidence-claim','evidence-get','evidence-list','evidence-unresolved','evidence-state','evidence-retry','current-live','evidence-live','deadline','deliver-alerts','status'].map(s=>`cadence-${s}`),
  ...['evaluate','plan','reserve','submit','close','rollback','list'].map(s=>`refresh-${s}`)]);
const errorCodes = new Set(['PG_CONNECT_TIMEOUT','Error','ETIMEDOUT','ECONNRESET','ENOTFOUND','EAI_AGAIN',
  'ValidationError','ConflictError','TargetError','StateError','ClaimError','CadenceSchemaError','GateModelUnavailable','42P01','3D000','42501','57P01']);

export function runnerAlertPlan({ target, job, slot, edition = null, week = null, terminal = 'success', reason = null,
  cadenceMet = null, observedBlogs = null, newsStatus = null, errorCode = null, roundupHeld = false, cliFailure = null,
  topicSupplyIncident = null, now = new Date() }) {
  week = /^\d{4}-W\d{2}$/.test(week ?? '') ? week : isoWeekKey(now);
  if (topicSupplyIncident) {
    const supply = topicSupplyIncident;
    if (supply.state !== 'open' || supply.target !== target || !['TOPIC_SUPPLY_LOW','TOPIC_SUPPLY_UNAVAILABLE'].includes(supply.code)) return null;
    const plan = { target, job:'topic-discovery', slot:supply.id, stage:'supply', code:'low-supply', week,
      cause:supply.code, normal:count(supply.normal), rejected:Object.values(supply.rejected ?? {}).reduce((sum,n)=>sum+(count(n)??0),0) };
    incidentKey(plan);
    return plan;
  }
  const failure = terminal === 'failure' || Boolean(errorCode);
  const deficit = job === 'weekly-blog' && cadenceMet === false;
  const held = job === 'weekly-roundup' && roundupHeld;
  // Evidence-only daily no-post is an observed healthy terminal, not a page.
  if (job === 'news' && newsStatus === 'no_eligible_candidate' && !failure) return null;
  if (!failure && !deficit && !held) return null;
  const incident = { target, job, slot: held && edition ? edition : slot, stage: 'failure', code: 'technical-failure' };
  incidentKey(incident);
  const observed = job === 'weekly-blog' ? count(observedBlogs) : null;
  return { ...incident, week,
    cause: held ? 'roundup-held' : deficit && !failure ? 'blog-deficit' : causes.get(reason) ?? 'technical-failure',
    ...(cliFailure ? { operation:operations.has(cliFailure.operation)?cliFailure.operation:'unknown',
      errorCode:errorCodes.has(cliFailure.errorCode)?cliFailure.errorCode:'unknown', elapsedMs:count(cliFailure.elapsedMs) } : {}),
    observedBlogs: observed, remainingBlogs: observed == null ? null : Math.max(0, 2 - observed) };
}

export function runnerAlertDetails(plan) {
  incidentKey(plan);
  const cause = [...causes.values(), 'technical-failure','TOPIC_SUPPLY_LOW','TOPIC_SUPPLY_UNAVAILABLE'].includes(plan.cause) ? plan.cause : 'technical-failure';
  const observed = count(plan.observedBlogs);
  const progress = plan.job === 'weekly-blog'
    ? ` Blog output ${observed ?? 'unknown'}/2; remaining ${observed == null ? 'unknown' : Math.max(0, 2 - observed)}.` : '';
  const week = /^\d{4}-W\d{2}$/.test(plan.week ?? '') ? plan.week : 'unknown';
  const operation = plan.operation ? ` Operation ${operations.has(plan.operation)?plan.operation:'unknown'}; elapsed ${count(plan.elapsedMs)??'unknown'}ms; code ${errorCodes.has(plan.errorCode)?plan.errorCode:'unknown'}.` : '';
  const owner = plan.stage === 'supply' ? 'topic-discovery; review rejected intents and restore verified supply' : 'operator; inspect private run receipts and restore this slot';
  return `Target ${plan.target}; job ${plan.job}; slot/edition ${plan.slot}; week ${week}; cause ${cause}.${progress}${operation} Owner: ${owner}.`;
}
