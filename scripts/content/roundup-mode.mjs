// Weekly roundup publication mode per content target (docs/specs/weekly-roundup-v2.md
// §10.1). Compiled code at the pinned SHA: never an environment, request or CLI
// toggle. Changing either value requires a reviewed PR; the production value is
// the owner's protected action. The runner loads this from the pinned tree and
// the trusted CLI checks it before opening a DB.
export const ROUNDUP_PUBLICATION = Object.freeze({ staging: 'structured-v2', production: 'census-only' });
export const ROUNDUP_OPTIONAL_SOURCES = Object.freeze({ instagram: Object.freeze({ enabled: true, provider: 'apify' }) });
export const ROUNDUP_MODES = Object.freeze(['census-only', 'structured-v2']);

// Incremental paid data providers remain off/$0. Model calls use the existing
// news per-call limits and fixed edition call ceilings, not this data policy.
export const ROUNDUP_PAID_PROVIDERS = Object.freeze(Object.fromEntries(
  ['apify', 'serper', 'byteplus-ark'].map((provider) => [provider, Object.freeze({
    enabled: false, maxRunUsd: 0, maxWeekUsd: 0,
  })]),
));

export function roundupPaidProviderReason(provider) {
  const policy = ROUNDUP_PAID_PROVIDERS[provider];
  if (!policy?.enabled || !(policy.maxRunUsd > 0) || !(policy.maxWeekUsd > 0)) return 'paid-provider-disabled';
  // Positive caps alone cannot bound an unmetered request. Activation needs a
  // reviewed accounting adapter with usage/remaining-budget and hard stops.
  return 'paid-budget-unavailable';
}

export function assertRoundupPaidProvider(provider) {
  const reason = roundupPaidProviderReason(provider);
  if (reason) throw Object.assign(new Error(`roundup_${reason}:${provider}`), { code: reason });
}

// ARK is also reachable through the shared model resolver. Keep the same $0
// block on that route, including explicitly selected authors/reviewers.
export function assertRoundupModelProvider(resolved) {
  if (resolved?.provider?.id === 'byteplus-ark') assertRoundupPaidProvider('byteplus-ark');
}

export function assertRoundupSourceEnv(env, target) {
  const forbidden = ['CONTENT_DATABASE_URL', 'CONTENT_DATABASE_URL_UNPOOLED', 'CONTENT_DB_NAME',
    'CONTENT_SITE_BYPASS', 'CONTENT_DEPLOY_HOOK_URL', 'SLACK_WEBHOOK_URL',
    'GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_API_TOKEN'];
  if (forbidden.some((key) => env[key])) throw new Error('roundup_source_env_privileged');
  if (target !== undefined && (!['staging', 'production'].includes(target) || env.ROUNDUP_SOURCE_TARGET !== target))
    throw new Error('roundup_source_target_mismatch');
}

// The mode for a target, or null (fail closed: `roundup publication disabled`).
export function roundupPublicationMode(target) {
  const mode = Object.hasOwn(ROUNDUP_PUBLICATION, target) ? ROUNDUP_PUBLICATION[target] : null;
  return ROUNDUP_MODES.includes(mode) ? mode : null;
}
