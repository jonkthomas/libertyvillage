import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants as osConstants } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as wait } from 'node:timers/promises';

// The installed runner is a standalone file; keep its path allowlist local.
function refreshFileFor(dataset = 'posts') {
  if (!['posts', 'topics', 'services', 'businesses'].includes(dataset)) throw new Error('unknown refresh dataset');
  return `data/${dataset}.json`;
}

export const JOBS = Object.freeze({
  'topic-discovery': { calendar: 'Mon *-*-* 10:00:00 UTC', kind: 'topic-discovery' },
  // Refresh loop (docs/runbooks/refresh-loop.md); the timer stays disabled until a staging proof.
  'seo-improvements': { calendar: 'Tue *-*-* 04:23:00 UTC', kind: 'refresh' },
  'discover-businesses': { calendar: 'Mon *-*-* 13:00:00 UTC', kind: 'business' },
  news: { calendar: '*-*-* 12:17:00 UTC', kind: 'news' },
  'weekly-growth-report': { calendar: 'Thu *-*-* 10:37:00 UTC', kind: null },
  'weekly-blog': { calendar: 'Sun,Wed *-*-* 11:00:00 UTC', kind: 'blog' },
  'weekly-blog-prepare': { calendar: 'Mon,Tue *-*-* 14:00:00 UTC', kind: 'blog' },
  'october-blog-backfill': { calendar: '*-*-* 15:37:00 UTC', kind: 'blog' },
  // On-demand only (no timer): staging until John authorizes production.
  'weekly-roundup': { calendar: null, kind: 'roundup', stagingOnly: true },
  // On-demand only: the ops fixer (ops/ops-fixer) retries a failed site rebuild.
  'deploy-retry': { calendar: null, kind: null },
});
export const PUBLIC_REMOTE = 'https://github.com/jonkthomas/libertyvillage.git';
const BASE_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'NODE_ENV', 'LV_VOICE_BLOCKING'];
const DB_ENV = ['CONTENT_DATABASE_URL', 'CONTENT_DATABASE_URL_UNPOOLED', 'CONTENT_DB_NAME', 'CONTENT_TARGET', 'CONTENT_SITE_URL', 'CONTENT_SITE_BYPASS', 'CONTENT_DEPLOY_HOOK_URL', 'SLACK_WEBHOOK_URL', 'INDEXNOW_ENABLED'];
const SOURCE_ENV = {
  'topic-discovery': ['CONTENT_DATABASE_URL', 'CONTENT_DB_NAME', 'GOOGLE_APPLICATION_CREDENTIALS', 'POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE', 'SERPAPI_API_KEY'],
  'discover-businesses': ['SERPAPI_API_KEY', 'PEXELS_API_KEY'],
  news: ['SERPAPI_API_KEY', 'SERPER_API_KEY', 'TREG_TOKEN', 'LV_NEWS_TREG_MAX_CALLS', 'OPENROUTER_API_KEY', 'BYTEPLUS_API_KEY', 'ARK_API_KEY', 'DEEPSEEK_API_KEY', 'GOOGLE_API_KEY'],
  'weekly-growth-report': ['GOOGLE_APPLICATION_CREDENTIALS', 'POSTHOG_PERSONAL_API_KEY_LIBERTYVILLAGE'],
  'seo-improvements': ['GOOGLE_APPLICATION_CREDENTIALS'],
  // APIFY_API_TOKEN (Instagram provider) is scoped to this source process only:
  // never trustedEnv, the generator, the gate or any other job (spec §4.4).
  'weekly-roundup': ['SERPER_API_KEY', 'APIFY_API_TOKEN', 'OPENROUTER_API_KEY', 'BYTEPLUS_API_KEY', 'ARK_API_KEY',
    'DEEPSEEK_API_KEY', 'GOOGLE_API_KEY', 'ROUNDUP_REASON_PROVIDER', 'ROUNDUP_REVIEW_PROVIDER'],
};

export function childEnv(source, keys) {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined && source[key] !== '').map((key) => [key, source[key]]));
}

export function assertTarget(env, target) {
  if (!['staging', 'production'].includes(target) || env.CONTENT_TARGET !== target) throw new Error('target mismatch');
  const wanted = target === 'staging' ? 'lv_staging' : 'neondb';
  if (env.CONTENT_DB_NAME !== wanted) throw new Error('database name mismatch');
  for (const key of ['CONTENT_DATABASE_URL', 'CONTENT_DATABASE_URL_UNPOOLED']) {
    if (!env[key] || new URL(env[key]).pathname.slice(1) !== wanted) throw new Error(`${key} database mismatch`);
  }
  if (!env.CONTENT_DEPLOY_HOOK_URL || !/^https:\/\//.test(env.CONTENT_DEPLOY_HOOK_URL)) throw new Error('deploy hook required');
  if (target === 'production') {
    if (env.CONTENT_SITE_URL !== 'https://libertyvillage.co' || env.CONTENT_SITE_BYPASS) throw new Error('production site/bypass mismatch');
    if (!env.LV_RUNNER_PRODUCTION_ENABLED || env.LV_RUNNER_PRODUCTION_ENABLED !== '1') throw new Error('production disabled');
  } else if (!env.CONTENT_SITE_URL || !/^https:\/\//.test(env.CONTENT_SITE_URL) || env.CONTENT_SITE_URL === 'https://libertyvillage.co' || !env.CONTENT_SITE_BYPASS) {
    throw new Error('staging site/bypass mismatch');
  }
  if (env.GH_TOKEN || env.GITHUB_TOKEN || env.GITHUB_API_TOKEN || env.GITHUB_ACTIONS) throw new Error('GitHub write binding refused');
}

export function slotKey(job, target, slot) {
  if (!JOBS[job] || !['staging', 'production'].includes(target) || !/^[a-zA-Z0-9_-]{8,80}$/.test(slot)) throw new Error('invalid run identity');
  return `runner:${job}:${target}:${slot}`;
}

export function freshSlot(date = new Date()) {
  return `${date.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
}

export function allowedGeneratedPath(rel, job) {
  if (rel.includes('\\') || rel.startsWith('/') || rel.split('/').includes('..')) return false;
  if (/^data\/[^/]+\.json$/.test(rel)) return true;
  if (job === 'weekly-blog' && /^public\/images\/blog\/[a-z0-9][a-z0-9-]*\.jpg$/.test(rel)) return true;
  return /^tasks\/(?:auto-blog-runs|seo-improve-runs)\/[a-zA-Z0-9_./-]+$/.test(rel) || /^tasks\/(?:seo-improve-summary\.md|seo-scores\.json|auto-blog-dry-run\.json)$/.test(rel);
}

export function changedPaths(root, trusted) {
  // The SDK owns scratch/.git: never load its config, hooks, fsmonitor or index
  // in a trusted process. Compare scratch files against the pinned trusted index.
  const args = ['--git-dir', path.join(trusted, '.git'), '--work-tree', root,
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const env = { ...childEnv(process.env, BASE_ENV), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const result = spawnSync('git', args, { cwd: trusted, encoding: 'utf8', env });
  if (result.status !== 0) throw new Error('git status failed');
  const fields = result.stdout.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i].slice(0, 2);
    paths.push(fields[i].slice(3));
    if (status.includes('R') || status.includes('C')) i++;
  }
  return paths;
}

// The blog SDK writes analytics for its own prompting. It is neither a trusted
// content output nor a reason to reject an otherwise valid generated post.
export function generatedPathsForTransfer(paths, job) {
  // Scratch is disposable: only declared transfer artifacts cross into trusted
  // code. Never inspect or copy any other generator-created file contents.
  return paths.filter((rel) => allowedGeneratedPath(rel, job));
}

export function seoCodeSuggestionPath(rel) {
  // Data backups and task notes are scratch-only, not proposals to change code.
  // Every other off-lane path (including root config/public/CI) needs a human PR.
  return !rel.startsWith('data/') && (!rel.startsWith('tasks/') || /\.(?:[mc]?js|jsx|tsx?|py|sh|ya?ml)$/.test(rel));
}

// Compare with the freshly exported DB snapshot, never Git HEAD: exported
// posts can differ from Git even when an SDK agent produced nothing new.
export function hasOneNewBlogPost(exported, generated) {
  if (!Array.isArray(exported) || !Array.isArray(generated) || generated.length !== exported.length + 1) return false;
  const existing = new Set(exported.map((post) => post?.slug));
  return generated.filter((post) => typeof post?.slug === 'string' && post.slug && !existing.has(post.slug)).length === 1;
}

export function copyGenerated(scratch, trusted, job, paths = changedPaths(scratch, trusted)) {
  if (paths.length > 100 || paths.some((rel) => !allowedGeneratedPath(rel, job))) throw new Error('scratch output outside allowlist');
  let bytes = 0;
  for (const rel of paths) {
    const source = path.join(scratch, rel);
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('scratch output is not a regular file');
    bytes += stat.size;
    if (bytes > 20 * 1024 * 1024) throw new Error('scratch output too large');
    if (rel.endsWith('.json')) JSON.parse(fs.readFileSync(source, 'utf8'));
  }
  for (const rel of paths) {
    const dest = path.join(trusted, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(scratch, rel), dest);
  }
  return paths;
}

export function acceptGeneratedOutput(scratch, trusted, job, paths, exportedPosts, refresh = false) {
  // Refresh reads only bounded posts JSON, without copying any scratch files.
  // refreshDeps grafts the target into the export before writing the checkout.
  // Other data, reports, images and code remain disposable in scratch.
  if (job === 'seo-improvements' && refresh) {
    const dataset = typeof refresh === 'object' ? refresh.dataset ?? 'posts' : 'posts';
    refreshFileFor(dataset);
    const file = `data/${dataset}.json`;
    return { posts: paths.includes(file) ? readBoundedJson(path.join(scratch, file), 20 * 1024 * 1024) : exportedPosts };
  }
  // Validate type, symlinks and aggregate bytes before any untrusted JSON read.
  const changed = copyGenerated(scratch, trusted, job, paths);
  if (job === 'weekly-blog' && !hasOneNewBlogPost(exportedPosts, readJson(path.join(trusted, 'data', 'posts.json')))) throw new Error('blog generated no post');
  return changed;
}

// Diagnostics stay in the private JSONL, never Slack. Preserve bounded
// validation/rejection guidance, stripping credentials and URL query strings.
export function diagnosticMessage(value, env = process.env) {
  if (typeof value !== 'string') return undefined;
  let text = value;
  for (const [key, secret] of Object.entries(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL|WEBHOOK|BYPASS|GOOGLE_SERVICE_ACCOUNT_JSON|DATAFORSEO_LOGIN|GA_PROPERTY_ID/i.test(key) && secret?.length) text = text.split(secret).join('[redacted]');
  }
  return text.replace(/(?:https?|postgres(?:ql)?):\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]+|xox[baprs]-[\w-]+)/g, '[redacted]')
    .replace(/Bearer\s+[^\s,;"'}]+/gi, '[redacted]')
    .replace(/["']?(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, '[redacted]')
    .replace(/["']?(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*["']?[^\s,;"'}]+/gi, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 2048) || undefined;
}
function cliOperation(args) {
  const command = args[1];
  const subs = command === 'cadence' ? ['preflight', 'reserve-budget', 'reserve', 'renew', 'release', 'attempt', 'attach', 'outcome', 'count', 'consumed', 'unresolved', 'evidence-claim', 'evidence-get', 'evidence-list', 'evidence-unresolved', 'evidence-state', 'evidence-retry', 'current-live', 'evidence-live', 'deadline', 'deliver-alerts', 'status']
    : command === 'refresh' ? ['evaluate', 'plan', 'reserve', 'submit', 'close', 'rollback', 'list'] : [];
  if (subs.includes(args[2])) return `${command}-${args[2]}`;
  return ['cadence', 'refresh', 'migrate', 'seed', 'submit', 'gate', 'prepare', 'release', 'held-close', 'held-expire', 'deploy', 'unpublish', 'rollback', 'gc-assets', 'reset', 'export', 'lookup', 'show', 'list', 'pending', 'stats', 'restore-snapshot', 'verify-parity', 'history'].includes(command) ? command : 'unknown-cli';
}

export function classifyCliFailure(binary, args, result, env = process.env) {
  if (path.basename(binary) !== 'node' || args[0] !== 'scripts/content/cli.mjs') return null;
  const classes = new Map([
    ['ValidationError', ['cli-validation', 'fix-source']], ['ConflictError', ['cli-conflict', 'reload-snapshot']],
    ['TargetError', ['cli-target', 'check-binding']], ['StateError', ['cli-state', 'inspect-submission']],
    ['ClaimError', ['cli-claim', 'retry-original-slot']], ['ECONNRESET', ['cli-network', 'retry-original-slot']],
    ['ETIMEDOUT', ['cli-network', 'retry-original-slot']], ['ENOTFOUND', ['cli-network', 'retry-original-slot']],
    ['EAI_AGAIN', ['cli-network', 'retry-original-slot']], ['57P01', ['cli-database', 'retry-original-slot']],
    ['CadenceSchemaError', ['cli-schema', 'check-cadence-migrations']],
    ['GateModelUnavailable', ['gate-model-unavailable', 'inspect-gate-model']],
    ['42P01', ['cli-schema', 'check-cadence-migrations']],
    ['3D000', ['cli-database-target', 'check-binding']],
    ['42501', ['cli-permission', 'check-database-role']],
  ]);
  let payload;
  const stdout = result.stdout;
  if (typeof stdout === 'string' && Buffer.byteLength(stdout) <= 8192) {
    try { payload = JSON.parse(stdout.trim()); } catch { /* no safe envelope */ }
  }
  const operation = cliOperation(args);
  // pg-pool replaces a timed-out handshake with Error (no SQLSTATE/code).
  // A generic ETIMEDOUT or a statement timeout is insufficient evidence.
  const connectTimeout = payload?.error === 'Error' && payload.message === 'Connection terminated due to connection timeout'
    || operation === 'cadence-preflight' && payload?.error === 'ETIMEDOUT' && typeof payload.message === 'string' && /^connect ETIMEDOUT(?:\s|$)/.test(payload.message);
  let classification = connectTimeout ? ['cli-db-connect-timeout', `inspect-${operation}`]
    : typeof payload?.error === 'string' ? classes.get(payload.error) : null;
  if (!classification && payload?.error === 'Error' && typeof payload.message === 'string' && payload.message.length <= 2048) {
    if (/\b(?:HTTP|status)\s*5\d\d\b/i.test(payload.message)) classification = ['cli-server', 'retry-original-slot'];
    else if (/^(?:fetch failed|network error|connect ECONNRESET|socket hang up)$/i.test(payload.message)) classification = ['cli-network', 'retry-original-slot'];
  }
  if (!classification && result.error?.code === 'ETIMEDOUT') classification = ['cli-timeout', 'retry-original-slot'];
  classification ??= ['cli-operation', `inspect-${operation}`];
  // Project the error envelope, never raw stdout or nested conflicts/content.
  // 64 ASCII code chars + 500 redacted message chars keep it below 2 KiB,
  // including UTF-8 and JSON escaping. Oversized/unstructured stdout is omitted.
  const code = typeof payload?.error === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(payload.error)
    ? diagnosticMessage(payload.error, env)?.slice(0, 64) : null;
  const envelopeMessage = code && code !== 'ConflictError' ? diagnosticMessage(payload.message, env)?.slice(0, 500) : undefined;
  const errorEnvelope = code ? { error: code, ...(envelopeMessage ? { message: envelopeMessage } : {}) }
    : { error: 'unavailable', reason: typeof stdout === 'string' && Buffer.byteLength(stdout) > 8192 ? 'oversized' : 'not-error-envelope' };
  const errorCode = connectTimeout && code === 'Error' ? 'PG_CONNECT_TIMEOUT' : code ?? result.error?.code ?? 'unknown';
  const message = payload?.error === 'ValidationError' ? diagnosticMessage(payload.message, env) : undefined;
  // Stderr remains separate; neither envelope nor excerpt is sent to Slack.
  const excerpt = message ? undefined : diagnosticMessage([
    payload?.error === 'GateModelUnavailable' && typeof payload?.message === 'string' ? payload.message.slice(0, 600) : '',
    String(result.stderr ?? '').split('\n').filter(Boolean).slice(-20).join('\n'),
  ].filter(Boolean).join(' | '), env)?.slice(0, 500);
  return { reason: classification[0], action: classification[1], operation, errorCode, errorEnvelope,
    exit: Number.isInteger(result.status) ? result.status : null,
    ...(Number.isFinite(result.elapsedMs) ? { elapsedMs: result.elapsedMs } : {}),
    ...(message ? { message } : {}), ...(excerpt ? { excerpt } : {}) };
}

export function command(binary, args, { cwd, env, allowExit = [], onFailure } = {}) {
  const start = performance.now();
  const result = spawnSync(binary, args, { cwd, env, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 45 * 60_000 });
  const elapsedMs = Math.round(performance.now() - start);
  const failed = result.error || result.status !== 0;
  const cliFailure = failed ? classifyCliFailure(binary, args, { ...result, elapsedMs }, { ...process.env, ...env }) : null;
  if (cliFailure) onFailure?.(cliFailure); // Includes allowed nonzero exits and caught refill errors.
  if (result.error || (result.status !== 0 && !allowExit.includes(result.status))) {
    const failure = new Error(`${path.basename(binary)} ${args[0] ?? ''} exit ${result.status ?? 'signal'}`);
    failure.exit = result.status;
    failure.cliFailure = cliFailure;
    failure.code = result.error?.code;
    throw failure;
  }
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', elapsedMs, ...(cliFailure ? { cliFailure } : {}) };
}

// This sole retry entry point constructs ONLY the read-only schema inspection.
// openDb/current_database + preflightCadenceSchema execute SELECTs; no slot,
// content, gate, deployment or notification mutation can run in this step.
export async function runCadencePreflight(target, { cliCall = cli, log = () => {}, wait: delay = wait } = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const start = performance.now();
    try {
      const result = cliCall(['cadence', 'preflight', '--target', target]);
      log('cadence-preflight-attempt', { operation: 'cadence-preflight', attempt, exit: result.code, errorCode: null,
        elapsedMs: result.elapsedMs ?? Math.round(performance.now() - start) });
      return result;
    } catch (error) {
      const detail = error?.cliFailure;
      log('cadence-preflight-attempt', { operation: 'cadence-preflight', attempt,
        elapsedMs: Math.round(performance.now() - start), ...detail });
      if (attempt !== 1 || detail?.reason !== 'cli-db-connect-timeout' || detail.operation !== 'cadence-preflight') throw error;
      log('cadence-preflight-retry', { operation: 'cadence-preflight', attempt: 2, waitMs: 45000,
        elapsedMs: detail.elapsedMs, errorCode: detail.errorCode, exit: detail.exit });
      await delay(45000);
    }
  }
}

// Only the bounded source-unavailable lines a discovery script prints, never raw stderr.
export function sourceWarnings(stderr) {
  return String(stderr ?? '').split('\n').filter((line) => /^topic discovery: [A-Za-z ]{1,40} source failed: /.test(line))
    .slice(0, 5).map((line) => line.slice(0, 200));
}

export function parseJson(text) { return JSON.parse(text.trim()); }
export function gateDiagnostic(result) {
  // Exit 0 is included: the success receipt carries the judging model (and D4
  // judgedByFallback), so a silent judge downgrade stays visible in the log.
  if (![0, 1, 2].includes(result.code) || typeof result.stdout !== 'string' || Buffer.byteLength(result.stdout) > 32768) return {};
  try {
    const receipt = parseJson(result.stdout);
    const message = diagnosticMessage(receipt.message);
    return { ...(typeof receipt.decision === 'string' && /^[a-z-]{1,40}$/.test(receipt.decision) ? { decision: receipt.decision } : {}),
      ...(typeof receipt.model === 'string' && /^[\w.-]{1,40}\/[\w.-]{1,60}$/.test(receipt.model) ? { model: receipt.model } : {}),
      ...(receipt?.judgedByFallback === true ? { judgedByFallback: true } : {}),
      ...(receipt?.fallbackJudgeNotice === true && receipt?.judgedByFallback === true ? { fallbackJudgeNotice: true } : {}),
      ...(message ? { message } : {}) };
  } catch { return {}; }
}
export function summarizeNewsDecision(result, discovery = null) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const code = (value) => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) ? value : null;
  const codes = (values) => [...new Set((Array.isArray(values) ? values : []).slice(0, 100).map((value) => code(value?.code ?? value)).filter(Boolean))];
  const evaluations = Array.isArray(result.evaluations) ? result.evaluations : null;
  const knownErrors = new Set(['no_model_credential', 'json_parse_failed', 'empty_model_text', 'invalid_json_response',
    'payload_not_object', 'missing_post_object', 'run_dir_missing', 'missing_--run', 'kimi_no_refresh_token', 'kimi_refresh_failed']);
  const errorCode = result.error == null ? null : knownErrors.has(result.error) || /^http_[45]\d\d$/.test(result.error) ? result.error
    : /^timeout_after_\d{1,9}ms$/.test(result.error) ? 'model_timeout'
    : /^unsupported_provider_api:/.test(result.error) ? 'unsupported_provider_api' : 'other';
  const refusals = new Map();
  for (const row of (evaluations ?? []).slice(0, 1000)) {
    const stage = [row.prefilter, row.gate, row.eligibility].find((item) => item?.ok === false);
    if (!stage) continue;
    const refusal = code(stage.code) ?? 'other';
    refusals.set(refusal, (refusals.get(refusal) ?? 0) + 1);
  }
  return {
    published: result.published === 1 ? 1 : 0,
    discovered: count(result.discovered) ?? (Array.isArray(discovery?.candidates) ? discovery.candidates.length : null),
    evaluated: count(result.evaluated) ?? count(result.considered) ?? (evaluations ? evaluations.length : null),
    considered: count(result.considered) ?? (evaluations ? evaluations.length : null),
    passedPrefilter: count(result.passedPrefilter),
    passedEvidence: count(result.passedEvidence),
    refusals: Object.fromEntries(refusals),
    status: code(result.status),
    errorCode,
    finalGateCode: code(result.ready?.code),
    validationFailureCodes: codes(result.validation?.failureCodes ?? result.validation?.failures),
    humanGates: codes(result.validation?.humanGates),
    tregFallbackCalls: count(result.tregFallbackCalls),
  };
}
export const trustedEnv = (env) => childEnv(env, [...BASE_ENV, ...DB_ENV, 'OPENROUTER_API_KEY']);
export const refreshCommandEnv = (env, args) => ({ ...trustedEnv(env),
  ...(args[0] === 'refresh' && args[1] === 'submit' ? childEnv(env, ['DEEPSEEK_API_KEY']) : {}) });
export const sourceEnv = (env, job) => ({ ...childEnv(env, [...BASE_ENV, ...(SOURCE_ENV[job] ?? [])]),
  ...(job === 'weekly-roundup' && env.CONTENT_TARGET ? { ROUNDUP_SOURCE_TARGET: env.CONTENT_TARGET } : {}) });
// The root-owned generator helper's environment (it adds nothing secret itself).
export const generatorEnv = (env) => childEnv(env, ['PATH', 'HOME', 'LANG', 'TZ']);

// The shared plain-English map (ops/weekly-digest/lib/plain-english.mjs). This file
// is installed alone, so load it from the repo checkout; a missing map degrades
// to a plain generic sentence, never to no alert.
let plainEnglish;
async function loadPlainEnglish() {
  if (plainEnglish !== undefined) return plainEnglish;
  const rel = 'ops/weekly-digest/lib/plain-english.mjs';
  for (const href of [new URL('../weekly-digest/lib/plain-english.mjs', import.meta.url).href, pathToFileURL(path.join(repo, rel)).href]) {
    try { plainEnglish = await import(href); return plainEnglish; } catch { /* try the next location */ }
  }
  plainEnglish = null;
  return plainEnglish;
}

const DATE_LABEL = /^\d{4}-\d{2}-\d{2}$/;
const dayLabel = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${iso}T00:00:00Z`));
const words = (key) => String(key).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').toLowerCase();

// Bounded census counts in words ("2 units, 1 core units; set aside: 1 below minimum").
function censusWords(census) {
  const { byReason = {}, ...counts } = censusCounts(census);
  const found = Object.entries(counts).map(([key, n]) => `${n} ${words(key)}`).join(', ');
  const aside = Object.entries(byReason).map(([key, n]) => `${n} ${words(key)}`).join(', ');
  return [found && `found ${found}`, aside && `set aside ${aside}`].filter(Boolean).join('; ');
}

export function alertText(args, plain) {
  const text = baseAlertText(args, plain);
  return args.incidentReference ? text.replace(/\nRef: ([^\n]*)$/, (_, ref) => `\nRef: ${ref} · ${args.incidentReference}`) : text;
}
function baseAlertText(args, plain) {
  if (args.topicSupplyIncident) {
    const supply = args.topicSupplyIncident;
    return [supply.cause === 'TOPIC_SUPPLY_UNAVAILABLE' ? 'Topic supply could not be verified.' : `Topic supply is low: ${supply.normal ?? 'unknown'} eligible normal intents (target 16; low-water 8).`,
      `Why it matters: ${supply.rejected} rejected intents; fewer than four weeks of verified supply may remain.`,
      'What you need to do: Topic discovery owner: restore a complete census and review rejected intents against verified directory facts.',
      `Ref: supply ${supply.slot}`].join('\n');
  }
  const generic = `${args.job} did not finish (${args.target}). Details are in the weekly report.\nRef: run ${args.slot}`;
  // D4: the fallback-judge notice is a success-path alert — the generic
  // "did not finish" line must never be used for it. With the formatter it
  // renders through plainAlertText; without it, a one-liner still fires.
  if (args.fallbackJudge && !plain) {
    return `${args.job} on ${args.target} published via fallback judge ${args.fallbackJudge}.\nRef: run ${args.slot}`;
  }
  if (!plain) return generic;
  // A partial map (missing export) or a throwing formatter must never drop the alert.
  try { return plainAlertText(args, plain) || generic; } catch { return generic; }
}

function plainAlertText({ job, target, slot, reason = null, codeSuggestion = false, holdCensus = null, holdWeek = null, stuckSubmissionId = null, exhaustedLabel = null, fallbackJudge = null }, plain) {
  const stuck = Number.isSafeInteger(stuckSubmissionId) && stuckSubmissionId > 0;
  const { explain, jobName, siteName, slackBody, midSentence } = plain;
  const site = siteName(target);
  const ref = `run ${slot}`;
  if (fallbackJudge) {
    return slackBody({
      what: `${jobName(job)} on ${site} published via fallback judge ${fallbackJudge}.`,
      why: 'The primary gate model was unavailable, so a configured fallback model approved the publication.',
      todo: 'Nothing to do. Check the gate model catalog if this repeats.',
      link: plain.LINKS.digest, ref,
    });
  }
  if (exhaustedLabel) {
    const e = explain('backfill exhausted');
    const day = DATE_LABEL.test(exhaustedLabel) ? dayLabel(exhaustedLabel) : 'one October date';
    return slackBody({ what: `${jobName(job)} on ${site}: gave up on the ${day} post. ${e.cause}`, why: e.impact, todo: e.action, link: e.link, ref });
  }
  if (holdCensus) {
    const e = explain('roundup held');
    const week = typeof holdWeek === 'string' && DATE_LABEL.test(holdWeek) ? ` for the week of ${dayLabel(holdWeek)}` : '';
    const counts = censusWords(holdCensus);
    return slackBody({ what: `${jobName(job)} held back on ${site}${week}. ${e.cause}`, why: e.impact, todo: e.action, link: e.link, ref: counts ? `${ref} · ${counts}` : ref });
  }
  if (stuck) {
    return slackBody({
      what: `${jobName(job)} on ${site}: a new post passed its page check but is not the live version.`,
      why: 'It does not count toward the weekly plan until it is live.', todo: 'Check that the post is showing on the site.',
      link: plain.LINKS.digest, ref: `${ref} · submission #${stuckSubmissionId} · inspect the original run`,
    });
  }
  const e = explain(codeSuggestion ? 'SEO code suggestion; human PR required' : (reason ?? 'operational-error'));
  return slackBody({ what: `${jobName(job)} on ${site}: ${midSentence(e.title)}. ${e.cause}`, why: e.impact, todo: e.action, link: e.link, ref });
}

async function loadAlertModules() {
  // Installed standalone runner: the installer copies this small shared closure
  // beside it, so pre-checkout failures do not depend on a working repo fetch.
  for (const base of [new URL('../weekly-digest/lib/', import.meta.url), new URL('./lv-runner-alerts/', import.meta.url), pathToFileURL(path.join(repo,'ops/weekly-digest/lib')+path.sep)]) {
    try { return { ...await import(new URL('runner-alert-contract.mjs',base)), ...await import(new URL('incidents.mjs',base)) }; } catch { /* next supported layout */ }
  }
  throw new Error('runner alert modules unavailable');
}

export async function alertFailure(args, fetchImpl = fetch) {
  const { webhook, stateFile, log, now = new Date(), receiptStateFile = '/var/lib/lv-ops-fixer/notification-receipts.json' } = args;
  const safeLog = (event, details) => { try { log?.(event, details); } catch { /* a failed log must not silence the send */ } };
  try {
    let plan, helpers;
    if (stateFile && !args.codeSuggestion && !args.exhaustedLabel && !args.fallbackJudge) {
      helpers = await loadAlertModules();
      plan = helpers.runnerAlertPlan({ ...args, terminal:args.terminal ?? 'failure', observedBlogs:args.observedBlogs ?? null,
        roundupHeld:Boolean(args.holdCensus), edition:args.holdWeek ?? null, now });
      if (!plan) return true;
    }
    const text = alertText({ ...args, ...(plan ? {incidentReference:helpers.runnerAlertDetails(plan),
      ...(plan.stage === 'supply' ? {topicSupplyIncident:plan} : {})} : {}) }, await loadPlainEnglish());
    if (plan) {
      const record = (status) => safeLog('incident-receipt',{version:1,target:plan.target,job:plan.job,slot:plan.slot,stage:plan.stage,code:plan.code,status,at:new Date(now).toISOString()});
      let receipts = [];
      try { receipts = Object.values(helpers.readState(receiptStateFile).incidents); }
      catch { safeLog('incident-persistence-failed',{stage:'receipt-read',code:'receipt-unavailable'}); }
      let attempted = false, accepted = false;
      const send = async(url,init) => {
        attempted = true;
        const response = await fetchImpl(url,{...init,body:JSON.stringify({text})});
        accepted = response.ok;
        return response;
      };
      try {
        const result = await helpers.deliverIncident({incident:plan,stateFile,webhook,now:new Date(now).toISOString(),receipts,send});
        const status = result.status === 'already-sent' ? 'sent' : result.status;
        record(status);
        return status === 'sent';
      } catch {
        safeLog('incident-persistence-failed',{stage:plan.stage,code:'journal-unavailable'});
        // A journal failure before any network attempt must not silence the
        // alert. Never issue a second request after an uncertain/accepted send.
        if (!attempted && webhook) {
          try { await send(webhook,{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(10_000)}); } catch { /* outcome stays unknown */ }
        }
        record('unknown');
        return accepted;
      }
    }
    if (!webhook) return false;
    const response = await fetchImpl(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
    return response.ok;
  } catch { return false; }
}

const stateRoot = process.env.LV_RUNNER_STATE_ROOT || '/var/lib/lv-runner';
const repo = process.env.LV_RUNNER_REPO || '/srv/lv-runner/repo';
const logRoot = process.env.LV_RUNNER_LOG_ROOT || '/var/log/lv-runner';
const node = process.execPath;
const gitEnv = childEnv(process.env, ['PATH', 'HOME', 'LANG', 'TZ']);
const logLine = (file, event, details = {}) => fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event, ...details })}\n`, { mode: 0o600 });
const cliFailureLog = new AsyncLocalStorage();

export function contentCli(args, { root = repo, allowed = [], log = cliFailureLog.getStore(), env = process.env } = {}) {
  return command(node, ['scripts/content/cli.mjs', ...args], { cwd: root, env: refreshCommandEnv(env, args), allowExit: allowed,
    onFailure: (detail) => { if (log) logLine(log, 'cli-failure', detail); } });
}
const cli = (args, root = repo, allowed = []) => contentCli(args, { root, allowed });

function checkout(target, log) {
  if (!fs.existsSync(path.join(repo, '.git'))) {
    fs.mkdirSync(path.dirname(repo), { recursive: true });
    command('git', ['clone', '--no-checkout', PUBLIC_REMOTE, repo], { env: gitEnv });
  }
  const remote = command('git', ['remote', 'get-url', 'origin'], { cwd: repo, env: gitEnv }).stdout.trim();
  if (remote !== PUBLIC_REMOTE) throw new Error('untrusted origin');
  const ref = target === 'staging' ? 'staging' : 'main';
  command('git', ['fetch', '--no-tags', 'origin', ref], { cwd: repo, env: gitEnv });
  const sha = command('git', ['rev-parse', 'FETCH_HEAD'], { cwd: repo, env: gitEnv }).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid code SHA');
  command('git', ['checkout', '--detach', '--force', sha], { cwd: repo, env: gitEnv });
  command('git', ['clean', '-fdx'], { cwd: repo, env: gitEnv });
  command('npm', ['ci', '--ignore-scripts'], { cwd: repo, env: gitEnv });
  logLine(log, 'code-pinned', { sha, ref });
  return sha;
}

function source(script, args, job, log) {
  const result = command(node, [script, ...args], { cwd: repo, env: sourceEnv(process.env, job) });
  const warnings = sourceWarnings(result.stderr);
  logLine(log, 'source-complete', { script, exit: result.code, ...(warnings.length ? { warnings } : {}) });
  return result;
}

export function runNewsPublish({ discovery, publish, discovered, dryRun = false, log }, execute = source) {
  try {
    return execute('scripts/news-pilot/publish.mjs', [`--run=${discovery}`, `--out=${publish}`, '--vault=/dev/null', ...(dryRun ? ['--dry-run'] : [])], 'news', log);
  } catch (error) {
    // The publisher persists its funnel before exiting on model/schema failures.
    // Preserve that decision, then retain the original failing command outcome.
    try {
      const result = readJson(path.join(publish, 'result.json'));
      const decision = summarizeNewsDecision(result, discovered);
      if (decision.errorCode && result.published === 0 && result.exitCode === error.exit &&
          ((error.exit === 3 && result.status === 'error') || (error.exit === 4 && result.status === 'validation_failed'))) {
        error.newsModelFailure = true;
      }
      logLine(log, 'news-decision', decision);
    } catch { /* Missing/malformed artifact or failed logging must not mask the source failure. */ }
    throw error;
  }
}

export function newsTerminalResult(published, discovered = null) {
  const decision = summarizeNewsDecision(published, discovered);
  if (decision.errorCode) throw new Error(published.exitCode === 5 ? 'news write failed' : 'news model technical failure');
  return {noChanges:decision.published !== 1, reason:decision.status === 'no_eligible_candidate' ? 'news-no-eligible-candidate' : 'news-no-post'};
}

export function parseDiscoveryOutcome(stdout, category) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > 512 || !stdout.endsWith('\n')) throw new Error('invalid discovery outcome');
  let value;
  try { value = JSON.parse(stdout.trim()); } catch { throw new Error('invalid discovery outcome'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'category,mapsRequests,outcome'
    || value.category !== category || !['added','empty'].includes(value.outcome)
    || !Number.isSafeInteger(value.mapsRequests) || value.mapsRequests < 0 || value.mapsRequests > 1) throw new Error('invalid discovery outcome');
  return value;
}

export function runScopedEvidenceSource(category, log, execute = command) {
  if (!DISCOVERY_CATEGORIES.has(category)) throw new Error('invalid evidence category');
  const result = execute(node, ['scripts/discover-businesses.mjs', `--category=${category}`, '--max=3'],
    { cwd: repo, env: sourceEnv(process.env, 'discover-businesses'), allowExit: [1, 2, 3] });
  if (log) logLine(log, 'source-complete', { script: 'scripts/discover-businesses.mjs', exit: result.code });
  if (result.code === 3) throw new Error('Maps discovery unavailable');
  if (result.code !== 0) throw new Error('evidence discovery failed');
  return parseDiscoveryOutcome(result.stdout, category);
}

function discoverEvidence(evidence, category, target, log, allowSource = true, notifications = null) {
  const key = evidence.discovery_key;
  const find = () => parseJson(cli(['lookup', '--idempotency-key', key, '--target', target]).stdout);
  let found = find();
  if (found.submissionId == null) {
    if (evidence.state !== 'claimed' || !allowSource) return { state: 'empty' };
    const outcome = runScopedEvidenceSource(category, log);
    if (outcome.outcome === 'empty') return { state: 'empty' };
    try { cli(['submit', '--dir', '.', '--kind', 'business', '--idempotency-key', key, '--actor', `runner:weekly-blog-evidence#${evidence.original_key.slice(-16)}`]); }
    catch (error) {
      found = find();
      if (found.submissionId == null) throw error;
    }
    found = find();
  }
  if (found.submissionId == null || found.kind !== 'business') throw new Error('discovery submission missing');
  const gateResult = gateEvidenceSubmission(found.submissionId, target,
    `runner:weekly-blog-evidence#${evidence.original_key.slice(-16)}`,
    (args, allowExit) => cli(args, repo, allowExit), (event, details) => logLine(log, event, details), notifications);
  if (gateResult.state !== 'smoked') return gateResult;
  const verifiedSlugs = liveBusinessSlugs(found.submissionId, target);
  return verifiedSlugs.length ? { state: 'smoked', submissionId: found.submissionId, verifiedSlugs } : { state: 'empty' };
}
function liveBusinessSlugs(submissionId, target) {
  const value = parseJson(cli(['cadence', 'evidence-live', '--submission-id', String(submissionId), '--target', target]).stdout);
  return Array.isArray(value?.verifiedSlugs) && value.verifiedSlugs.every((slug) => typeof slug === 'string') ? value.verifiedSlugs : [];
}

// npm's relative .bin links must stay relative inside scratch. Without this,
// fs.cpSync rewrites them to the trusted repo, loading two Next.js instances
// during scratch builds and breaking its AsyncLocalStorage prerender context.
export function copyScratchTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: true, verbatimSymlinks: true });
}

export const REFRESH_RUNTIME_FILES = [
  'scripts/seo-improve-agent.js',
  'scripts/lib/agent-sdk-openrouter.mjs',
  'scripts/prompts/seo-refresh-system.md',
  'scripts/prompts/lv-voice.md',
  'scripts/lib/lv-voice-lint.mjs',
  'scripts/blog-lint.mjs',
  'scripts/lib/referenced-businesses.mjs',
  'scripts/lib/refresh-lint.mjs',
  'scripts/lib/refresh-pages.mjs',
  'scripts/lib/refresh-precheck.mjs',
  'scripts/lib/refresh-candidates.mjs',
  'scripts/lib/topic-key.mjs',
  'scripts/content/validate.mjs',
  'scripts/content/canonical.mjs',
  'scripts/content/refresh-diagnostics.mjs',
  'scripts/content/images.mjs',
  'scripts/content/validation-error.mjs',
  'scripts/automation/blog-source-pack.mjs',
  'lib/content/datasets.json',
];

export function prepareGeneratorScratch(from, to, refresh = null) {
  if (!refresh) return copyScratchTree(from, to);
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(refresh.slug ?? '')) throw new Error('invalid refresh slug');
  const dataset = refresh.dataset ?? 'posts';
  refreshFileFor(dataset);
  if (dataset !== 'posts' && refresh.mode !== 'snippet') throw new Error('non-blog refresh must use snippet mode');
  const targets = readJson(path.join(from, `data/${dataset}.json`)).filter((post) => post.slug === refresh.slug);
  if (targets.length !== 1) throw new Error('refresh target missing or duplicated');
  for (const rel of REFRESH_RUNTIME_FILES) {
    fs.mkdirSync(path.dirname(path.join(to, rel)), { recursive: true });
    fs.copyFileSync(path.join(from, rel), path.join(to, rel));
  }
  // The full business export preserves the trusted linter's attribution index.
  // Keep it outside writable data/: only posts.json can be changed by the writer.
  const businesses = readJson(path.join(from, 'data/businesses.json'));
  if (!Array.isArray(businesses)) throw new Error('refresh business records missing');
  // Read-only evidence under the existing scripts/ sandbox boundary, bounded to 20 lines.
  const learningLines = String(refresh.learnings ?? '').split('\n').slice(-20);
  while (Buffer.byteLength(learningLines.join('\n')) > 24000) learningLines.shift();
  fs.writeFileSync(path.join(to, 'scripts/refresh-learnings.md'), learningLines.join('\n'));
  fs.writeFileSync(path.join(to, 'scripts/refresh-businesses.json'), JSON.stringify(businesses) + '\n');
  // Link and image inventories are trusted, read-only evidence outside data/.
  const live = Object.fromEntries(['posts', 'services', 'topics', 'buildings', 'neighborhoods'].map((dataset) => [dataset,
    readJson(path.join(from, `data/${dataset}.json`)).map((record) => ({ slug: record.slug,
      title: record.title, pluralName: record.pluralName, name: record.name, metaTitle: record.metaTitle,
      ...(Object.hasOwn(record, 'roundupCoverage') ? { roundupCoverage: record.roundupCoverage } : {}) }))]));
  const sourceRef = refresh.target === 'production' ? 'origin/main' : refresh.target === 'staging' ? 'origin/staging' : 'HEAD';
  const tracked = spawnSync('git', ['ls-tree', '-r', '-z', sourceRef, '--', 'public/images'], { cwd: from, encoding: 'utf8' });
  if (tracked.status !== 0) throw new Error('refresh image inventory unavailable');
  const images = Object.fromEntries(tracked.stdout.split('\0').filter(Boolean).map((entry) => {
    const [meta, file] = entry.split('\t');
    return [file, meta.split(' ')[2]];
  }));
  const manifest = path.join(from, '.content-export/manifest.json');
  const mediaPaths = fs.existsSync(manifest) ? (readJson(manifest).media ?? []).map((asset) => asset.path) : [];
  fs.writeFileSync(path.join(to, 'scripts/refresh-preflight.json'), JSON.stringify({ live, images, mediaPaths, sourceRef }) + '\n');
  // Copy runtime dependencies, as on the legacy path. No application tree, Git
  // metadata, settings or skills enter this scratch tree.
  copyScratchTree(fs.realpathSync(path.join(from, 'node_modules')), path.join(to, 'node_modules'));
  fs.mkdirSync(path.join(to, 'data'), { recursive: true });
  fs.writeFileSync(path.join(to, `data/${dataset}.json`), JSON.stringify(targets) + '\n');
}

// Scratch Git metadata is untrusted after the SDK runs. Inspect only a small,
// regular detached HEAD; never block on a FIFO or read an unbounded device/file.
export function readScratchHead(scratch) {
  const file = path.join(scratch, '.git', 'HEAD');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 40 || stat.size > 128) throw new Error('generator changed pinned commit');
    const bytes = Buffer.alloc(129);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== stat.size) throw new Error('generator changed pinned commit');
    const head = bytes.subarray(0, count).toString('utf8').trim();
    if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('generator changed pinned commit');
    return head;
  } finally { fs.closeSync(fd); }
}

function generator(job, slot, topic, dryRun, log, notifications = {}) {
  const scratch = path.join(stateRoot, 'scratch', slot);
  let failed = false;
  let stage = 'scratch-prepare';
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    prepareGeneratorScratch(repo, scratch, topic?.refresh);
    const exportedPosts = job === 'weekly-blog' || topic?.refresh ? readJson(path.join(repo, 'data', `${topic?.refresh?.dataset ?? 'posts'}.json`)) : null;
    const requestDir = path.join(stateRoot, 'generator-requests');
    fs.mkdirSync(requestDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(requestDir, `${slot}.json`), `${JSON.stringify({ topic: topic?.title ?? '', dryRun, ...(topic?.refresh ? { refresh: topic.refresh } : {}), ...(topic?.heldSchedule ? { heldSchedule: topic.heldSchedule } : {}) })}\n`, { mode: 0o600 });
    // The root-owned helper validates this path, changes ownership, and starts a
    // transient service as lv-generator with strict filesystem protection.
    const helper = '/usr/local/libexec/lv-runner-generator';
    stage = 'helper-exit';
    const helperResult = command('sudo', ['-n', helper, job, slot], { cwd: repo, env: generatorEnv(process.env), allowExit: job === 'weekly-blog' || topic?.refresh ? [1] : [] });
    if (topic?.refresh) {
      stage = 'relay-parse';
      if (Buffer.byteLength(helperResult.stdout) > 1024) throw Object.assign(new Error('invalid refresh relay'), { code: 'invalid-relay' });
      const failure = parseJson(helperResult.stdout);
      if (!failure || typeof failure !== 'object' || Array.isArray(failure)) throw Object.assign(new Error('invalid refresh relay'), { code: 'invalid-relay' });
      if (failure.reasonCode === 'refresh-generator-failed') throw Object.assign(new Error('refresh helper failed'), { failureDetail: failure.failureDetail });
      if (failure?.reasonCode === 'refresh-write-failed' && ['unknown', 'EROFS', 'EACCES', 'EBUSY', 'ENOENT', 'ENOSPC'].includes(failure.errorCode)) {
        logLine(log, 'refresh-write-failed', { reasonCode: failure.reasonCode, errorCode: failure.errorCode });
        throw Object.assign(new Error('refresh writes failed'), { reason: failure.reasonCode, errorCode: failure.errorCode });
      }
      stage = 'helper-exit';
      if (helperResult.code !== 0) throw Object.assign(new Error('refresh generator failed'), { code: 'helper-exit', exit: helperResult.code });
      // The isolated tree intentionally has no Git checkout. Only its one
      // bounded output is read; refreshDeps retains the strict graft backstop.
      stage = 'output-read';
      const output = acceptGeneratedOutput(scratch, repo, job, [`data/${topic.refresh.dataset ?? 'posts'}.json`], exportedPosts, topic.refresh);
      logLine(log, 'generator-output-accepted', { paths: 0 });
      return output;
    }
    const diagnostic = job === 'weekly-blog' ? readGeneratorRelay(helperResult) : null;
    if (diagnostic) logLine(log, 'generator-outcome', diagnostic);
    const head = command('git', ['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv }).stdout.trim();
    if (readScratchHead(scratch) !== head) throw new Error('generator changed pinned commit');
    const allPaths = changedPaths(scratch, repo);
    const paths = generatedPathsForTransfer(allPaths, job);
    const discarded = allPaths.filter((rel) => !allowedGeneratedPath(rel, job));
    if (discarded.length) logLine(log, 'generator-output-discarded', { paths: discarded.slice(0, 20).map((rel) => rel.slice(0, 160)), omitted: Math.max(0, discarded.length - 20) });
    if (job === 'weekly-blog' && !paths.includes('data/posts.json')) throw noPostError(diagnostic);
    if (job === 'seo-improvements' && discarded.some(seoCodeSuggestionPath)) {
      notifications.codeSuggestion = true;
      logLine(log, 'seo-code-suggestion', { paths: discarded.filter(seoCodeSuggestionPath).slice(0, 20).map((rel) => rel.slice(0, 160)) });
    }
    let changed;
    try { changed = acceptGeneratedOutput(scratch, repo, job, paths, exportedPosts, Boolean(topic?.refresh)); }
    catch (error) { if (job === 'weekly-blog' && error.message === 'blog generated no post') throw noPostError(diagnostic); throw error; }
    if (job === 'weekly-blog' && diagnostic?.postWritten === false) throw new Error('generator diagnostic contradicted post');
    logLine(log, 'generator-output-accepted', { paths: topic?.refresh ? 0 : changed.length });
    return changed;
  } catch (error) {
    failed = true;
    if (topic?.refresh) {
      const detail = error.failureDetail ?? { stage, code: error instanceof SyntaxError ? 'invalid-json' : error.code, exit: error.exit ?? error.cliFailure?.exit };
      error.failureDetail = {
        stage: ['scratch-prepare', 'ownership-transfer', 'unit-run', 'unit-read-back', 'relay-build', 'ownership-restore', 'helper-exit', 'relay-parse', 'output-read', 'output-validate'].includes(detail.stage) ? detail.stage : stage,
        code: Object.hasOwn(osConstants.errno, detail.code) || ['invalid-json', 'invalid-relay', 'invalid-artifact', 'artifact-changed', 'helper-exit'].includes(detail.code) ? detail.code : 'unknown',
        ...(Number.isInteger(detail.exit) && detail.exit >= 0 && detail.exit <= 255 ? { exit: detail.exit } : {}),
      };
      // Installed runner and pinned checkout can be on different releases. Keep
      // the cause even when the older refresh loop drops exception properties.
      logLine(log, 'refresh-generator-failed', { failureDetail: error.failureDetail });
    }
    throw error;
  } finally {
    try { fs.rmSync(scratch, { recursive: true, force: true }); }
    catch (error) {
      // Preserve the generator/copy/validation error if cleanup also fails.
      if (!failed) throw error;
    }
  }
}

const GENERATOR_REASONS = new Set(['post-written','unsupported-grounding','insufficient-sources','sdk-error','generator-error','no-post-unspecified','duplicate','absent']);
// Same fixed vocabulary as generator_diag.py: never persist claim text or URLs.
const GENERATOR_VALIDATION_CODES = new Set([
  'invalid-pack-header', 'invalid-fingerprint', 'invalid-check-time', 'future-generated-at',
  'invalid-max-age', 'stale-generated-at', 'missing-businesses', 'invalid-source-count',
  'invalid-source-inventory', 'invalid-source', 'invalid-claims', 'invalid-premise-claims',
  'stale-internal-inventory', 'invalid-image-inventory', 'unsupported-premise', 'unsupported-directory-facet',
  'reserve-fact-floor', 'source-pack-size-limit', 'source-pack-sidecar-changed', 'missing-draft', 'storage',
  'draft-must-use-real-publish-date', 'no-attributed-business', 'business-outside-pack',
  'draft-changed-topic', 'draft-dropped-premise', 'invalid-relatedPosts',
  'invalid-relatedServices', 'invalid-relatedTopics', 'invalid-relatedBusinesses',
  'invalid-internal-link', 'missing-or-invalid-hero-image',
  'blog-lint:unrecorded-business', 'blog-lint:unsupported-address', 'blog-lint:unsupported-operational-premise',
  'blog-lint:unsupported-date', 'blog-lint:unsupported-hours', 'blog-lint:unsupported-price',
]);
export function parseGeneratorDiagnostic(stdout) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > 1024 || !stdout.endsWith('\n')) return null;
  let value;
  try { value = JSON.parse(stdout); } catch { return null; }
  // Require the helper's canonical single line (also rejects duplicate keys).
  if (!value || JSON.stringify(value) + '\n' !== stdout || typeof value.postWritten !== 'boolean'
    || !GENERATOR_REASONS.has(value.stopReason)
    || Object.keys(value).some((key) => !['postWritten', 'stopReason', 'validationCodes'].includes(key))) return null;
  if (Object.hasOwn(value, 'validationCodes') && (!Array.isArray(value.validationCodes)
    || value.validationCodes.length > 10 || value.validationCodes.some((code) => !GENERATOR_VALIDATION_CODES.has(code)))) return null;
  return value;
}
export function readGeneratorRelay({ code, stdout }) {
  const diagnostic = parseGeneratorDiagnostic(stdout);
  if (!diagnostic || (code === 0) !== diagnostic.postWritten || (diagnostic.stopReason === 'post-written') !== diagnostic.postWritten
    || ![0, 1].includes(code) || diagnostic.stopReason === 'absent') throw new Error('generator outcome unavailable');
  if (['sdk-error','generator-error'].includes(diagnostic.stopReason)) throw new Error('generator technical failure');
  return diagnostic;
}
function noPostError(diagnostic) {
  if (diagnostic?.postWritten === true) return new Error('generator diagnostic contradicted post');
  const error = new Error('blog generated no post');
  if (diagnostic?.validationCodes) error.validationCodes = diagnostic.validationCodes;
  if (diagnostic?.postWritten === false && ['unsupported-grounding','insufficient-sources'].includes(diagnostic.stopReason)) error.groundedRefusal = diagnostic.stopReason;
  return error;
}

function submitAndGate(job, target, slot, log, extra = [], onSubmission = null, notifications = null) {
  const kind = JOBS[job].kind;
  const identity = slotKey(job, target, slot);
  const actor = `runner:${job}#${slot}`;
  const submitted = parseJson(cli(['submit', '--dir', '.', '--kind', kind, '--idempotency-key', identity, '--actor', actor, ...extra]).stdout);
  if (submitted.voiceWarnings) logLine(log, 'lv-voice-warning', submitted.voiceWarnings);
  const id = submitted.submissionId;
  logLine(log, 'submission', { id });
  if (id == null) return { id: null, success: true };
  onSubmission?.(id);
  return gate(id, target, actor, log, notifications);
}

function gate(id, target, actor, log, notifications = null) {
  const result = cli(['gate', '--submission', String(id), '--target', target, '--actor', actor], repo, [2, 3]);
  const diagnostic = gateDiagnostic(result);
  logLine(log, 'gate', { id, exit: result.code, ...diagnostic });
  // D4: a fallback-approved publish is surfaced as a notification, never a block.
  if (diagnostic.fallbackJudgeNotice && notifications) notifications.fallbackJudge ??= diagnostic.model;
  if (result.code === 2) throw new Error('gate blocked or rejected');
  if (result.code === 3) {
    const resume = cli(['deploy', '--target', target], repo, [3]);
    logLine(log, 'deploy-resume', { id, exit: resume.code });
    if (resume.code === 3) throw new Error('publish or propagation pending');
  }
  const shown = parseJson(cli(['show', '--submission', String(id), '--target', target]).stdout);
  const submission = shown.submission;
  if (submission.state !== 'published' || !submission.smoke_passed_at) throw new Error('submission lacks smoke success');
  return { id, success: true };
}

function lookup(job, target, slot, log, notifications = null) {
  const found = parseJson(cli(['lookup', '--idempotency-key', slotKey(job, target, slot), '--target', target]).stdout);
  if (found.submissionId == null) return null;
  if (found.kind !== JOBS[job].kind) throw new Error('idempotency kind mismatch');
  logLine(log, 'resume', { id: found.submissionId });
  return gate(found.submissionId, target, `runner:${job}#${slot}`, log, notifications);
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

// ---------------------------------------------------------------------------
// Durable cadence wiring (docs/specs/content-cadence-2026.md). The DB cadence
// tables are the only truth for slots, attempts, idempotency keys and consumed
// intents; /var/lib/lv-runner/topic-state.json is no longer read. Every step
// below takes injected deps so tests drive it with a fake CLI and generator.
// ---------------------------------------------------------------------------
export const CADENCE = Object.freeze({
  contentGoal: 2, maxContentSlot: 4, normalPerSlot: 3, reservePerWeek: 2, generationsPerRun: 4,
  leaseSeconds: 3600, reserveCategories: 20, catchUpWeeks: 4, sidecarMaxBytes: 128 * 1024, postsMaxBytes: 32 * 1024 * 1024,
  artifactMaxBytes: 2 * 1024 * 1024,
});
const OPEN_OUTCOMES = new Set([null, 'published', 'smoked']);
const isOpen = (attempt) => OPEN_OUTCOMES.has(attempt?.outcome ?? null);
const byOrdinal = (a, b) => Number(a.ordinal) - Number(b.ordinal);
const SIDECAR = /^tasks\/auto-blog-runs\/\d{4}-\d{2}-\d{2}-([a-z0-9-]+)-source-pack\.json$/;

// Wed primary, Fri recovery, Sun final catch-up (reserve intents only on Sunday).
export function dayPolicy(date) {
  const day = date.getUTCDay();
  return { phase: day === 3 ? 'primary' : day === 5 ? 'recovery' : day === 0 ? 'final' : 'on-demand', reserveAllowed: day === 0 };
}

// Untrusted generator/writer output: regular file, no symlink/FIFO, bounded bytes.
export function readBoundedJson(file, maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw Object.assign(new Error('artifact is not a bounded regular file'), { code: 'invalid-artifact' });
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size) throw Object.assign(new Error('artifact changed while reading'), { code: 'artifact-changed' });
    return JSON.parse(bytes.toString('utf8'));
  } finally { fs.closeSync(fd); }
}

function cadenceCaller(deps, target, week) {
  return (sub, extra = []) => parseJson(deps.cli(['cadence', sub, '--week-start', week, '--target', target, ...extra.map(String)]).stdout);
}

function gateState(deps, target, id, actor, { mode = 'gate', token, response } = {}) {
  // Gate exits 1 both after a durably notified terminal fixer error AND on
  // operational failures (e.g. a failed notification). Never let a later
  // `show` of the terminal state hide the original transport failure.
  const result = response ?? deps.cli([mode, '--submission', String(id), '--target', target, '--actor', actor,
    ...(mode === 'release' ? ['--token', token] : [])], [1, 2, 3]);
  const diagnostic = gateDiagnostic(result);
  deps.log('gate', { id, exit: result.code, ...result.cliFailure, ...diagnostic });
  // D4: surface a fallback-approved publish; the notification never blocks it.
  if (diagnostic.fallbackJudgeNotice) deps.onFallbackJudge?.(diagnostic.model);
  if (result.code === 1) {
    let receipt;
    if (typeof result.stdout === 'string' && Buffer.byteLength(result.stdout) <= 8192) {
      try { receipt = parseJson(result.stdout); } catch { /* not a terminal receipt */ }
    }
    if (Number(receipt?.submissionId) !== Number(id) || receipt?.state !== 'error'
      || receipt?.decision !== 'error' || receipt?.notified !== true || receipt?.error) {
      const failure = new Error('content gate failed');
      failure.cliFailure = result.cliFailure ?? classifyCliFailure(node, ['scripts/content/cli.mjs', mode], { stdout: result.stdout, stderr: result.stderr, status: 1, elapsedMs: result.elapsedMs });
      throw failure;
    }
  }
  if (result.code === 3) {
    const resume = deps.cli(['deploy', '--target', target], [3]);
    deps.log('deploy-resume', { id, exit: resume.code });
    if (resume.code === 3) return { state: 'published' };
  }
  // Only the trusted DB decides smoke; scratch receipts are never read.
  const submission = parseJson(deps.cli(['show', '--submission', String(id), '--target', target]).stdout).submission;
  if (submission?.state === 'prepared') return { state: 'held', prepared: true };
  if (submission?.held_binding && submission.live_seq == null && ['rejected','blocked','error'].includes(submission.state)) return { state: 'closed', needsClaim: true };
  if (submission?.state === 'published') return submission.smoke_passed_at ? { state: 'smoked', smokedAt: submission.smoke_passed_at } : { state: 'published' };
  if (['rejected', 'blocked', 'error'].includes(submission?.state)) return { state: submission.state };
  if (result.code === 2) return { state: 'rejected' };
  throw new Error('submission lacks smoke success');
}

// Business discovery shares the cadence gate's bounded terminal-error receipt.
// A durable, notified `error` closes this evidence attempt so another topic can
// proceed; an operational exit 1 remains an error, never fabricated evidence.
export function gateEvidenceSubmission(id, target, actor, cliCall, log = () => {}, notifications = null) {
  const result = gateState({ cli: cliCall, log, ...(notifications ? { onFallbackJudge: (model) => { notifications.fallbackJudge ??= model; } } : {}) }, target, id, actor);
  if (result.state === 'smoked') return { state: 'smoked' };
  if (result.state === 'published') return { state: 'pending' };
  if (['rejected', 'blocked', 'error'].includes(result.state)) return { state: 'empty' };
  throw new Error('submission lacks smoke success');
}

// Persist a gate result on the attempt. Smoke alone is never success: the item
// must be consumed (the CLI observes the hosted alias) AND appear in `cadence
// count` for the attempt's week; otherwise it is 'late-smoke' (smoke landed in a
// later week) or 'uncounted' (not current-live / alias not showing it).
// Publish/propagation pending keeps the attempt open; terminal reject/block/error
// frees the slot for the next DISTINCT intent.
function settleAttempt(deps, ctx, key, token, id, gate) {
  const outcome = (value) => ctx.call('outcome', ['--idempotency-key', key, '--token', token, '--outcome', value]);
  if (gate.state === 'smoked') {
    outcome('smoked');
    const late = typeof gate.smokedAt === 'string' && deps.modules.weekStartUtc(new Date(gate.smokedAt)) !== ctx.week;
    if (late) {
      // The trusted CLI verifies current-live alias proof before making this
      // original-week attempt terminal. If it refuses
      // because the post is not live, hold the original key and name its ID for
      // the operator; never silently free the slot or invent a smoke receipt.
      try { outcome('late-smoked'); }
      catch (error) {
        if (error?.cliFailure?.reason !== 'cli-state') throw error;
        const actualWeek = deps.modules.weekStartUtc(new Date(gate.smokedAt));
        // Roundup: the old week's own slug, proven by current-live (never by a
        // later week's count, which cannot include an old-week roundup slug).
        const live = ctx.lane === 'roundup' || ctx.policy?.phase === 'backfill'
          ? cadenceCaller(deps, ctx.target, ctx.week)('current-live', ['--submission-id', id]).live === true
          : cadenceCaller(deps, ctx.target, actualWeek)('count').content.some((item) => Number(item.submissionId) === Number(id));
        if (live) throw error;
        deps.log('cadence-prior-smoke-hold', { id, lane: ctx.lane, week: ctx.week, actualWeek, reason: 'not-current-live' });
        const hold = new Error(ctx.lane === 'roundup' ? 'prior roundup smoke not current-live' : 'prior content smoke not current-live');
        hold.stuckSubmissionId = Number(id);
        throw hold;
      }
      deps.log('cadence-smoked-uncounted', { id, late: true, consumed: false, counted: false });
      return 'late-smoke';
    }
    let consumed = false;
    let counted = false;
    try { outcome('consumed'); consumed = true; }
    catch (error) { deps.log('cadence-consume-refused', { id, reason: error?.cliFailure?.reason ?? 'operational-error' }); }
    if (ctx.policy?.phase === 'backfill') {
      // The trusted consumed transition proves this label's gate/revision/smoke
      // and hosted alias. Historical labels never credit weekly cadence.
      if (consumed) { deps.log('october-backfill-consumed', { id, counted: false }); return 'consumed'; }
      return 'uncounted';
    }
    try {
      const count = ctx.call('count');
      counted = (ctx.lane === 'roundup' ? count.roundup : count.content).some((item) => Number(item.submissionId) === Number(id));
    } catch (error) { deps.log('cadence-count-failed', { id, reason: error?.cliFailure?.reason ?? 'operational-error' }); }
    if (consumed && counted) { deps.log('cadence-consumed', { id }); return 'counted'; }
    deps.log('cadence-smoked-uncounted', { id, late, consumed, counted });
    return late ? 'late-smoke' : 'uncounted';
  }
  if (gate.state === 'published') { outcome('published'); return 'pending'; }
  outcome(gate.state);
  deps.log('cadence-attempt-closed', { id, outcome: gate.state });
  return 'closed';
}

// Deadline alerts are durable DB intents: every weekly-blog/roundup run first
// evaluates ended prior ISO weeks, oldest first: the immediate prior week,
// plus older weeks with a slot or attempt within CADENCE.catchUpWeeks, but only
// if their Monday is on/after the target's configured first missed-alert week.
// A missing config defaults to THIS run's week: no retroactive missed alerts,
// and no missed alerts at all until the operator sets a fixed start week.
// Deadline intents remain idempotent per target/week/type; per-week failures
// are logged and do not abort the run. Malformed configuration fails BEFORE it.
function missedAlertStartWeek(deps, target, week) {
  const value = deps.cadenceStartWeek;
  if (value === undefined || value === null || value === '') {
    deps.log('cadence-start-week-defaulted', { target, week });
    return week;
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : null;
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value
    || deps.modules.weekStartUtc(date) !== value) throw new Error('invalid cadence start week');
  return value;
}
function evaluatePriorWeek(deps, target, week, now) {
  const firstWeek = missedAlertStartWeek(deps, target, week);
  const weekAt = (back) => deps.modules.weekStartUtc(new Date(Date.parse(`${week}T00:00:00Z`) - back * 7 * 86400000));
  for (let back = CADENCE.catchUpWeeks; back >= 1; back--) {
    const prior = weekAt(back);
    if (prior < firstWeek) continue;
    const call = cadenceCaller(deps, target, prior);
    try {
      if (back > 1) {
        const status = call('status');
        if (!(status?.slots?.length || status?.attempts?.length)) continue;
      }
      const deadline = call('deadline', ['--now', now.toISOString()]);
      const alerts = Array.isArray(deadline?.alerts) ? deadline.alerts : [];
      deps.log('cadence-prior-week', { week: prior, due: Boolean(deadline?.due), alerts: alerts.length, created: alerts.filter((alert) => alert?.created).length });
    } catch (error) {
      deps.log('cadence-deadline-failed', { week: prior, reason: failureReason(error) });
    }
  }
  if (!deps.alertsEnabled) { deps.log('cadence-alert-delivery-skipped', { reason: 'no-webhook' }); return; }
  try {
    const delivered = cadenceCaller(deps, target, weekAt(1))('deliver-alerts');
    deps.log('cadence-alerts-delivered', { delivered: Number(delivered?.delivered) || 0, failed: Number(delivered?.failed) || 0, pending: Number(delivered?.pending) || 0 });
  } catch (error) { deps.log('cadence-alert-delivery-failed', { reason: failureReason(error) }); }
}

function resumeOpenAttempt(deps, ctx, attempt, token) {
  const key = attempt.idempotency_key;
  const found = parseJson(deps.cli(['lookup', '--idempotency-key', key, '--target', ctx.target]).stdout);
  if (found.submissionId == null) return { state: 'no-submission' };
  if (found.kind !== ctx.kind) throw new Error('idempotency kind mismatch');
  if (attempt.submission_id == null) ctx.call('attach', ['--idempotency-key', key, '--token', token, '--submission-id', found.submissionId]);
  else if (Number(attempt.submission_id) !== Number(found.submissionId)) throw new Error('idempotency kind mismatch');
  deps.log('resume', { id: found.submissionId, ordinal: attempt.ordinal });
  ctx.call('renew', ['--lane', ctx.lane, '--slot-number', attempt.slot_number, '--token', token, '--lease-seconds', CADENCE.leaseSeconds]);
  const submission = parseJson(deps.cli(['show', '--submission', String(found.submissionId), '--target', ctx.target]).stdout).submission;
  // Preparation cannot advance ordinary work through gate/deploy/smoke.
  if (ctx.prepareOnly && !submission.held_binding) return { state: 'pending', id: found.submissionId };
  if (ctx.prepareOnly && submission.state === 'published') return { state: 'pending', id: found.submissionId };
  if (submission.held_binding && submission.live_seq == null) {
    if (['rejected','blocked','error'].includes(submission.state)) return { state: 'closed', needsClaim: true };
    const close = (reason) => {
      deps.cli(['held-close', '--submission', String(found.submissionId), '--target', ctx.target, '--actor', ctx.actor, '--reason', reason]);
      deps.log('held-closed', { id: found.submissionId, reason });
      return { state: 'closed', needsClaim: true, id: found.submissionId };
    };
    if (ctx.call('count').contentCount >= CADENCE.contentGoal) return close('held-cancelled');
    try {
      if (submission.state === 'preparing') {
        const prepared = gateState(deps, ctx.target, found.submissionId, ctx.actor, { mode: 'prepare' });
        if (prepared.state !== 'held') return { ...prepared, id: found.submissionId };
      }
      if (ctx.prepareOnly || deps.now() < new Date(submission.release_at)) return { state: 'held', prepared: true, id: found.submissionId };
      const released = gateState(deps, ctx.target, found.submissionId, ctx.actor, { mode: 'release', token });
      if (released.state === 'closed') return { ...released, id: found.submissionId };
      return { state: settleAttempt(deps, ctx, key, token, found.submissionId, released), id: found.submissionId };
    } catch (error) {
      if (!['cli-state','cli-validation','cli-conflict'].includes(error?.cliFailure?.reason)) throw error;
      const current = parseJson(deps.cli(['show', '--submission', String(found.submissionId), '--target', ctx.target]).stdout).submission;
      if (!['preparing','prepared'].includes(current.state) || current.live_seq != null) throw error;
      return close('held-expired');
    }
  }
  const gate = gateState(deps, ctx.target, found.submissionId, ctx.actor);
  return { state: settleAttempt(deps, ctx, key, token, found.submissionId, gate), id: found.submissionId };
}

function blogCandidate(run, entry, snapshot, { reserve = false, consumed = new Set([...run.consumed, ...run.weekFingerprints]) } = {}) {
  const { checkTopicGroundability, buildSourcePack } = run.deps.modules;
  if (typeof entry?.title !== 'string' || !entry.title.trim() || typeof entry.key !== 'string' || !entry.key) return { skip: 'invalid-entry' };
  if (!reserve) {
    const checked = run.deps.modules.evaluateTopicEligibility(entry, { businesses: snapshot.businesses, publishedPosts: snapshot.posts,
      services: snapshot.services, guides: snapshot.topics, consumedFingerprints: [...consumed], now: run.deps.now() });
    return checked.ok ? { title: checked.editorialTitle, fingerprint: checked.fingerprint, topicKey: entry.key, pack: checked.pack, reserve: false, seasonal: checked.seasonal }
      : { skip: checked.reason };
  }
  const ground = checkTopicGroundability({ title: entry.title, kind: 'blog', businesses: snapshot.businesses, livePosts: snapshot.posts, services: snapshot.services, guides: snapshot.topics, consumedFingerprints: [...consumed] });
  if (!ground.ok) return { skip: ground.reason };
  if (!ground.fingerprint) return { skip: 'empty-fingerprint' };
  let built;
  if (reserve) {
    const reserved = reservePack(run.deps.modules, { title: ground.editorialTitle, category: entry.category, snapshot, now: run.deps.now() });
    if (reserved.skip) return { skip: reserved.skip };
    built = reserved;
  } else {
    built = buildSourcePack({ topic: ground.editorialTitle, businesses: snapshot.businesses, posts: snapshot.posts, services: snapshot.services, topics: snapshot.topics, now: run.deps.now() });
    if (!built.ok) return { skip: built.reason };
  }
  return { title: ground.editorialTitle, fingerprint: ground.fingerprint, topicKey: `${reserve ? 'reserve:' : ''}${entry.key}`, pack: built.pack, reserve };
}

function queueEntries(run, snapshot) {
  if (run.request.topic) return [{ kind: 'blog', title: run.request.topic, key: `manual:${createHash('sha256').update(run.request.topic).digest('hex').slice(0, 32)}` }];
  const entries = (Array.isArray(snapshot.queue?.topics) ? snapshot.queue.topics : []).filter((entry) => entry?.kind === 'blog');
  return run.deps.modules.rankQueuedTopics?.(entries) ?? entries;
}

const humanize = (category) => category.split('-').filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
const categoryOf = (record) => (typeof record?.category === 'string' ? record.category.trim().toLowerCase() : '');
const DISCOVERY_CATEGORIES = new Set(['restaurants','coffee-shops','bars','wine-bars','breweries','gyms','pilates','yoga-studios','hair-salons','barbers','nail-salons','spas','dentists','physiotherapy','chiropractors','massage-therapy','optometrists','bakeries','pizza','sushi','brunch-spots','pet-stores','dog-groomers','florists','tattoo-parlors']);
export function evidenceCategory(pack, snapshot) {
  const categories = new Set();
  for (const source of pack?.sources ?? []) {
    if (source?.kind !== 'business' || typeof source.id !== 'string') return null;
    const record = snapshot.businesses.find((item) => item.slug === source.id);
    const category = categoryOf(record);
    if (!DISCOVERY_CATEGORIES.has(category)) return null;
    categories.add(category);
  }
  return categories.size === 1 ? [...categories][0] : null;
}

// A reserve guide pack is built ONLY from its category's live records, so every
// source is in-category (categories partition the directory, so two reserve
// packs never share a record). The generator builds its sidecar from the full
// directory (scripts/weekly-blog-agent.js), so the guide runs only when that
// selection is the same category-pure pack; otherwise it is skipped before spend.
export function reservePack(modules, { title, category, snapshot, now }) {
  const records = (Array.isArray(snapshot.businesses) ? snapshot.businesses : []).filter((record) => categoryOf(record) === category);
  const input = { topic: title, posts: snapshot.posts, services: snapshot.services, topics: snapshot.topics, now, reserve: true };
  const built = modules.buildSourcePack({ ...input, businesses: records });
  if (!built.ok) return { skip: built.reason };
  const ids = new Set(built.pack.sources.map((source) => source.id));
  if (!modules.reserveGuideEligibility({ businesses: records.filter((record) => ids.has(record.slug)) }).ok) return { skip: 'reserve-ineligible' };
  const full = modules.buildSourcePack({ ...input, businesses: snapshot.businesses });
  if (!full.ok || full.pack.fingerprint !== built.pack.fingerprint) return { skip: 'reserve-generator-off-category', pack: built.pack };
  return { ok: true, pack: built.pack };
}

// Sunday reserve intents are derived from the directory, not the queue: one guide
// per business category whose live records alone pass reserveGuideEligibility
// (>=3 records, >=6 verbatim facts). Pack sources must also pass it, and two
// reserves in one run never share a record.
function reserveEntries(run, snapshot, { retryKey = null } = {}) {
  const byCategory = new Map();
  for (const record of Array.isArray(snapshot.businesses) ? snapshot.businesses : []) {
    const category = categoryOf(record);
    // Durable disjointness: a category already attempted as a reserve this week
    // (DB attempt topic key reserve:dir:<category>) is never reused.
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(category) || (run.reservedCategories.has(category) && retryKey !== `dir:${category}`)) continue;
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(record);
  }
  return [...byCategory]
    .filter(([, records]) => records.length >= 3 && run.deps.modules.reserveGuideEligibility({ businesses: records }).ok)
    .sort(([a, left], [b, right]) => right.length - left.length || a.localeCompare(b))
    .slice(0, CADENCE.reserveCategories)
    .map(([category]) => ({ key: `dir:${category}`, category, title: `${humanize(category)} in Liberty Village`, reserve: true }));
}

// Next distinct eligible intent, chosen BEFORE any generator spend.
export function eligibleInventory(run, snapshot) {
  const reserves = [];
  const used = new Set();
  for (const entry of reserveEntries(run, snapshot)) {
    const candidate = blogCandidate(run, entry, snapshot, { reserve: true });
    if (candidate.skip || run.weekFingerprints.has(candidate.fingerprint)
      || candidate.pack.sources.some((source) => used.has(source.id))) continue;
    reserves.push(candidate);
    for (const source of candidate.pack.sources) used.add(source.id);
    if (reserves.length >= 2) break;
  }
  // Normal and reserve floors describe distinct eligible intents. A queued
  // bakery/salon guide cannot also fill a directory reserve slot on Sunday.
  const reserveFingerprints = new Set(reserves.map((candidate) => candidate.fingerprint));
  const normal = new Set();
  const near = new Set(reserves.flatMap((candidate) => run.deps.modules.existingIntentKeys(candidate.title)));
  const rejected = {};
  const entries = queueEntries(run, snapshot);
  let scanned = 0;
  let seasonal = 0;
  const limit = run.deps.modules.SUPPLY.maxRows;
  for (const entry of entries.slice(0, limit)) {
    scanned++;
    const candidate = blogCandidate(run, entry, snapshot);
    const keys = candidate.skip ? [] : run.deps.modules.existingIntentKeys(candidate.title);
    const reason = candidate.skip || (reserveFingerprints.has(candidate.fingerprint) ? 'reserve intent' : normal.has(candidate.fingerprint) || keys.some((key) => near.has(key)) ? 'duplicate queue intent' : null);
    if (reason) { rejected[reason] = (rejected[reason] ?? 0) + 1; continue; }
    for (const key of keys) near.add(key);
    // A limited calendar window can be used now, but never promises eight
    // weeks of stock. Report it separately from evergreen normal capacity.
    if (candidate.seasonal) { seasonal++; continue; }
    normal.add(candidate.fingerprint);
    if (normal.size >= run.deps.modules.SUPPLY.target) break;
  }
  return { ...run.deps.modules.topicSupplyHealth(normal.size, { complete: Array.isArray(snapshot.queue?.topics) && !snapshot.queue?.unavailable && (normal.size >= 16 || entries.length <= limit) }),
    reserve: reserves.length, seasonal, scanned, rejected };
}

function writeInventoryState(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try { fs.writeSync(fd, `${JSON.stringify(value)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

// Data only: Order 2 owns Slack delivery/receipts. One durable open incident
// per target, retaining identity until observed recovery at the low-water line.
export function recordTopicSupplyIncident(root, target, week, health, now = new Date()) {
  if (!['staging', 'production', 'test'].includes(target)) throw new Error('invalid supply target');
  const file = path.join(root, 'topic-supply', target, 'incident.json');
  let previous = null;
  try { previous = fs.existsSync(file) ? readBoundedJson(file, 32768) : null; }
  catch (error) { if (health.complete) throw error; } // An unavailable receipt may replace unreadable evidence.
  const at = new Date(now).toISOString();
  if (health.complete && !health.low) {
    if (previous?.state === 'open') writeInventoryState(file, { ...previous, state: 'recovered', recoveredAt: at });
    return null;
  }
  const incident = { id: previous?.state === 'open' ? previous.id : `topic-supply:${target}:${randomUUID()}`,
    target, job: 'topic-discovery', stage: 'supply', week, state: 'open',
    code: health.complete ? 'TOPIC_SUPPLY_LOW' : 'TOPIC_SUPPLY_UNAVAILABLE',
    openedAt: previous?.state === 'open' ? previous.openedAt : at, observedAt: at,
    normal: health.complete ? health.normal : null, normalLabel: health.normalLabel, targetCount: 16, lowWater: 8,
    shortfall: health.shortfall, rejected: health.rejected, owner: 'topic-discovery',
    nextAction: health.complete ? 'Review rejected intents and add verified directory facts; retry bounded topic discovery.' : 'Restore a complete bounded queue census before claiming supply.' };
  writeInventoryState(file, incident);
  return incident;
}

function observeTopicSupply({ target, week, deps, measure }) {
  let health, incident;
  try {
    health = measure();
    incident = recordTopicSupplyIncident(deps.stateRoot, target, week, health, deps.now());
  } catch (error) {
    deps.log('topic-supply-census-unavailable', { week, reason: failureReason(error) });
    health = { ...deps.modules.topicSupplyHealth(0, { complete: false }), normal: null,
      reserve: null, seasonal: null, scanned: 0, rejected: { 'census unavailable': 1 } };
    try { incident = recordTopicSupplyIncident(deps.stateRoot, target, week, health, deps.now()); }
    catch (recordError) { deps.log('topic-supply-incident-unavailable', { week, reason: failureReason(recordError) }); }
  }
  if (incident) deps.log('topic-supply-incident', incident);
  deps.onTopicSupplyIncident?.(incident ?? null);
  return health;
}

export function inspectTopicSupply({ target, deps }) {
  const week = deps.modules.weekStartUtc(deps.now());
  const health = observeTopicSupply({ target, week, deps, measure: () => {
    const call = cadenceCaller(deps, target, week);
    const run = { deps, request: {}, consumed: new Set(call('consumed')),
      weekFingerprints: new Set(call('status').attempts.filter((attempt) => attempt.lane === 'content').map((attempt) => attempt.intent_fingerprint)),
      reservedCategories: new Set(call('reserve-budget').categories) };
    return eligibleInventory(run, deps.exportSnapshot());
  } });
  deps.log('topic-supply-health', { week, ...health });
  return health;
}

function nextCandidate(run, snapshot, { normal, reserve }) {
  const passes = [...(normal ? [false] : []), ...(reserve ? [true] : [])];
  for (const asReserve of passes) {
    for (const entry of asReserve ? reserveEntries(run, snapshot) : queueEntries(run, snapshot)) {
      const candidate = blogCandidate(run, entry, snapshot, { reserve: asReserve });
      if (candidate.skip) {
        if (!run.skipped.has(entry.key) && run.skipped.size < 50) { run.skipped.add(entry.key); run.deps.log('intent-skipped', { reason: String(candidate.skip).slice(0, 80), reserve: asReserve }); }
        continue;
      }
      if (run.weekFingerprints.has(candidate.fingerprint)) continue;
      if (asReserve && candidate.pack.sources.some((source) => run.reserveSourceIds.has(source.id))) continue;
      return candidate;
    }
  }
  return null;
}

function checkSidecar(run, changed, pack, snapshot) {
  const matches = changed.filter((rel) => SIDECAR.exec(rel)?.[1] === pack.intentKey);
  if (matches.length !== 1) return 'missing';
  const file = path.join(run.deps.repo, matches[0]);
  let sidecar;
  try { sidecar = readBoundedJson(file, CADENCE.sidecarMaxBytes); }
  catch { return 'unreadable'; }
  finally { fs.rmSync(file, { force: true }); }
  if (typeof sidecar?.fingerprint !== 'string' || sidecar.fingerprint !== pack.fingerprint) return 'fingerprint-mismatch';
  const verified = run.deps.modules.verifySourcePack(sidecar, { businesses: snapshot.businesses, posts: snapshot.posts, services: snapshot.services, topics: snapshot.topics, now: run.deps.now() });
  return verified.ok ? null : 'unverified';
}

// The generated post itself must be the draft this pack grounds (same checks the
// generator ran, re-run here in the trusted process against the fresh export).
function checkDraftBinding(run, pack, snapshot) {
  let posts;
  try { posts = readBoundedJson(path.join(run.deps.repo, 'data', 'posts.json'), CADENCE.postsMaxBytes); }
  catch { return 'posts-unreadable'; }
  const existing = new Set(snapshot.posts.map((post) => post?.slug));
  const added = Array.isArray(posts) ? posts.filter((post) => typeof post?.slug === 'string' && !existing.has(post.slug)) : [];
  if (added.length !== 1) return 'no-single-post';
  let imagePaths = [];
  try { imagePaths = fs.readdirSync(path.join(run.deps.repo, 'public', 'images', 'blog')).filter((name) => /^[a-z0-9-]+\.jpg$/.test(name)).slice(0, 5000).map((name) => `/images/blog/${name}`); }
  catch { /* no blog images */ }
  const checked = run.deps.modules.checkDraftAgainstPack(added[0], pack, { businesses: snapshot.businesses, posts: snapshot.posts, services: snapshot.services, topics: snapshot.topics, imagePaths, now: run.deps.now(), publicationAt: run.releaseAt ? new Date(run.releaseAt) : run.deps.now(), requireRealDate: true });
  if (checked.ok) return null;
  run.deps.log('draft-unbound', { errors: [...new Set(checked.errors.map((error) => String(error).split(':')[0].slice(0, 40)))].slice(0, 10),
    message: diagnosticMessage(checked.errors.join('; ')) });
  return 'unbound';
}

function writeTrustedPack(run, key, pack) {
  const dir = path.join(run.deps.stateRoot, 'source-packs');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);
  fs.writeFileSync(file, `${run.deps.modules.canonicalJson(pack)}\n`, { mode: 0o600 });
  return file;
}

// One intent in a reserved content slot: attempt -> generator -> sidecar check ->
// submit (trusted pack) -> attach -> gate. `existing` retries the SAME key/intent.
function attemptBlogIntent(run, slotNumber, token, candidate, snapshot, existing = null, evidence = null) {
  const { deps, call } = run;
  let key = existing?.idempotency_key;
  if (!key) {
    const recorded = evidence
      ? call('evidence-retry', ['--lane', 'content', '--slot-number', slotNumber, '--token', token, '--intent-fingerprint', candidate.fingerprint, '--topic-key', candidate.topicKey, '--source-pack-digest', candidate.pack.fingerprint, '--evidence-token', evidence.claim_token])
      : call('attempt', ['--lane', 'content', '--slot-number', slotNumber, '--token', token, '--intent-fingerprint', candidate.fingerprint, '--topic-key', candidate.topicKey, '--source-pack-digest', candidate.pack.fingerprint]);
    if (recorded.existing) throw new Error('cadence attempt already open');
    key = recorded.idempotencyKey;
  }
  run.weekFingerprints.add(candidate.fingerprint);
  deps.log('cadence-attempt', { slot: slotNumber, reserve: candidate.reserve, retry: Boolean(existing) });
  const fail = (reason, validationCodes) => {
    call('outcome', ['--idempotency-key', key, '--token', token, '--outcome', 'failed-before-submit']);
    deps.log('cadence-attempt-failed', { slot: slotNumber, reason, ...(validationCodes ? { validationCodes } : {}) });
    return { state: 'closed' };
  };
  const packPath = writeTrustedPack(run, key, candidate.pack);
  let changed;
  try { changed = deps.generate(candidate.title, run.releaseAt ? { target: run.target, weekStart: run.week, slotNumber, releaseAt: run.releaseAt } : undefined); }
  catch (error) {
    if (error?.message === 'blog generated no post') {
      const result = fail('no-post', error.validationCodes);
      if (error.groundedRefusal && !run.prepareOnly && !candidate.reserve && !existing && !evidence) return { ...result, refusal: { candidate, snapshot, key, reason: error.groundedRefusal } };
      return result;
    }
    fail('generator-error');
    throw error;
  }
  const refused = checkSidecar(run, changed, candidate.pack, snapshot);
  if (refused) return fail(`sidecar-${refused}`);
  const unbound = checkDraftBinding(run, candidate.pack, snapshot);
  if (unbound) return fail(`draft-${unbound}`);
  let submitted;
  let preparation;
  try {
    const response = deps.cli([run.prepareOnly ? 'prepare' : 'submit', '--dir', '.', '--kind', 'blog', '--idempotency-key', key, '--actor', run.actor, '--source-pack', packPath,
      ...(run.prepareOnly ? ['--week-start', run.week, '--slot-number', String(slotNumber), '--release-at', run.releaseAt, '--token', token] : [])], run.prepareOnly ? [1,2] : []);
    if (run.prepareOnly) preparation = response;
    submitted = parseJson(response.stdout);
    if (run.prepareOnly && response.code && !submitted.submissionId) {
      const found = parseJson(deps.cli(['lookup', '--idempotency-key', key, '--target', run.target]).stdout);
      const failure = Object.assign(new Error('content gate failed'), { cliFailure: response.cliFailure });
      if (found.submissionId != null) { failure.stuckSubmissionId = Number(found.submissionId); throw failure; }
      if (['cli-validation','cli-conflict','cli-state'].includes(response.cliFailure?.reason)) return fail('submit-refused');
      throw failure;
    }
  }
  catch (error) {
    if (error?.stuckSubmissionId) throw error;
    if (['cli-validation', 'cli-conflict'].includes(error?.cliFailure?.reason)) {
      deps.log('submit-refused', { ...error.cliFailure });
      return fail('submit-refused');
    }
    throw error;
  }
  if (submitted.voiceWarnings) deps.log('lv-voice-warning', submitted.voiceWarnings);
  if (submitted.submissionId == null) return fail('no-submission');
  deps.log('submission', { id: submitted.submissionId });
  if (run.prepareOnly) {
    return { ...gateState(deps, run.target, submitted.submissionId, run.actor, { mode: 'prepare', response: preparation }), id: submitted.submissionId };
  }
  call('attach', ['--idempotency-key', key, '--token', token, '--submission-id', submitted.submissionId]);
  call('renew', ['--lane', 'content', '--slot-number', slotNumber, '--token', token, '--lease-seconds', CADENCE.leaseSeconds]);
  const gate = gateState(deps, run.target, submitted.submissionId, run.actor);
  return { state: settleAttempt(deps, run, key, token, submitted.submissionId, gate), id: submitted.submissionId };
}

// Crash-before-submit: retry the same intent with the same key only if the
// fresh trusted pack is identical; otherwise close it before any next ordinal.
function retryBlogAttempt(run, slotNumber, token, attempt) {
  const snapshot = run.deps.exportSnapshot();
  const reserve = attempt.topic_key.startsWith('reserve:');
  const baseKey = reserve ? attempt.topic_key.slice('reserve:'.length) : attempt.topic_key;
  // A same-key retry may re-admit exactly its own reserve category.
  const entry = (reserve ? reserveEntries(run, snapshot, { retryKey: baseKey }) : queueEntries(run, snapshot)).find((item) => item.key === baseKey);
  const consumed = new Set([...run.consumed].filter((fingerprint) => fingerprint !== attempt.intent_fingerprint));
  const candidate = entry ? blogCandidate(run, entry, snapshot, { reserve, consumed }) : { skip: 'intent-missing' };
  if (candidate.skip || candidate.pack.fingerprint !== attempt.source_pack_digest || candidate.fingerprint !== attempt.intent_fingerprint) {
    run.call('outcome', ['--idempotency-key', attempt.idempotency_key, '--token', token, '--outcome', 'failed-before-submit']);
    run.deps.log('cadence-attempt-failed', { slot: slotNumber, reason: 'retry-intent-changed' });
    return { state: 'closed' };
  }
  if (run.budget < 1) return { state: 'deferred' };
  run.budget -= 1;
  return attemptBlogIntent(run, slotNumber, token, candidate, snapshot, attempt);
}

function processContentSlot(run, slotNumber, { resumeOnly = false } = {}) {
  const { deps, call } = run;
  const reservation = call('reserve', ['--lane', 'content', '--slot-number', slotNumber, '--owner', run.owner, '--lease-seconds', CADENCE.leaseSeconds]);
  if (!reservation.reserved) {
    deps.log('cadence-slot-held', { slot: slotNumber, holder: reservation.holder === 'self' ? 'self' : 'other' });
    return { state: 'held' };
  }
  const token = reservation.token;
  let claimClosed = false;
  if (run.prepareOnly) run.releaseAt = new Date(Date.parse(`${run.week}T11:00:00Z`) + (slotNumber === 1 ? 2 : 6) * 86400000).toISOString();
  try {
    const attemptsOf = () => call('status').attempts.filter((a) => a.lane === 'content' && Number(a.slot_number) === slotNumber).sort(byOrdinal);
    let attempts = attemptsOf();
    const latest = attempts.at(-1);
    if (reservation.slot?.state === 'consumed' || latest?.outcome === 'consumed') return { state: 'consumed', consumedId: Number(reservation.slot?.submission_id ?? latest?.submission_id) };
    if (latest && isOpen(latest)) {
      let resumed = resumeOpenAttempt(deps, run, latest, token);
      if (resumed.state === 'no-submission') resumed = retryBlogAttempt(run, slotNumber, token, latest);
      if (resumed.needsClaim) { claimClosed = true; return processContentSlot(run, slotNumber, { resumeOnly }); }
      if (resumed.state !== 'closed') return resumed;
      attempts = attemptsOf();
    }
    if (resumeOnly) return { state: 'closed' };
    let normalLeft = CADENCE.normalPerSlot - attempts.filter((a) => !String(a.topic_key).startsWith('reserve:')).length;
    while (run.budget > 0) {
      if (run.policy.phase === 'backfill' && normalLeft <= 0) break;
      const snapshot = deps.exportSnapshot();
      const candidate = nextCandidate(run, snapshot, { normal: normalLeft > 0, reserve: run.policy.reserveAllowed && run.reserveLeft > 0 });
      if (!candidate) break;
      if (candidate.reserve) {
        run.reserveLeft -= 1;
        run.reservedCategories.add(candidate.topicKey.slice('reserve:dir:'.length));
        for (const source of candidate.pack.sources) run.reserveSourceIds.add(source.id);
      } else normalLeft -= 1;
      run.budget -= 1;
      const result = attemptBlogIntent(run, slotNumber, token, candidate, snapshot);
      if (result.needsClaim) { claimClosed = true; return processContentSlot(run, slotNumber, { resumeOnly }); }
      if ((result.refusal && !run.evidencePassUsed) || (!result.refusal && result.state !== 'closed')) return result;
    }
    deps.log('cadence-slot-exhausted', { slot: slotNumber, budget: run.budget, normalLeft: Math.max(0, normalLeft), reserveLeft: run.reserveLeft });
    return { state: 'exhausted' };
  } finally {
    // The lease is always released. A pending publication keeps its DB attempt
    // open (outcome null/published), which fences the slot: the next run resumes
    // that same idempotency key instead of drafting a new candidate.
    try { if (!claimClosed) call('release', ['--lane', 'content', '--slot-number', slotNumber, '--token', token]); }
    catch (error) { deps.log('cadence-release-failed', { slot: slotNumber, reason: error?.cliFailure?.reason ?? 'operational-error' }); }
  }
}

// Unresolved work has no age cutoff: a VM may be down for more than the alert
// lookback. Inspect a bounded oldest-first page and never start new work while
// an older publication is pending, held by another owner or beyond the cap.
function recoverPriorContent(deps, target, slot, week) {
  const attempts = cadenceCaller(deps, target, week)('unresolved', ['--limit', 21, '--lane', 'content']);
  const prior = attempts.filter((a) => a.week_start_utc < week && !isBackfillSlot(a.slot_number));
  let budget = CADENCE.generationsPerRun;
  for (const attempt of prior.slice(0, CADENCE.maxContentSlot)) {
    const call = cadenceCaller(deps, target, attempt.week_start_utc);
    const owner = `runner:weekly-blog:${target}:${slot}`;
    const reserved = call('reserve', ['--lane', 'content', '--slot-number', attempt.slot_number,
      '--owner', owner, '--lease-seconds', CADENCE.leaseSeconds]);
    if (!reserved.reserved) throw new Error('prior content slot held');
    const run = { deps, call, target, slot, week: attempt.week_start_utc, request: {}, kind: 'blog', lane: 'content',
      actor: `runner:weekly-blog#${slot}`, owner, budget,
      consumed: new Set(cadenceCaller(deps, target, week)('consumed')),
      weekFingerprints: new Set(), reservedCategories: new Set(), reserveSourceIds: new Set(), skipped: new Set() };
    let result;
    try {
      result = resumeOpenAttempt(deps, run, attempt, reserved.token);
      if (result.state === 'no-submission') result = retryBlogAttempt(run, Number(attempt.slot_number), reserved.token, attempt);
      budget = run.budget;
    } finally {
      try { call('release', ['--lane', 'content', '--slot-number', attempt.slot_number, '--token', reserved.token]); }
      catch (error) { deps.log('cadence-release-failed', { slot: attempt.slot_number, reason: error?.cliFailure?.reason ?? 'operational-error' }); }
    }
    if (!['closed','counted','late-smoke'].includes(result.state)) throw new Error('prior content publication pending');
  }
  if (prior.length > CADENCE.maxContentSlot) throw new Error('prior content backlog exceeds recovery budget');
  return budget;
}

function recoverPriorEvidence(deps, target, week) {
  const old = cadenceCaller(deps, target, week)('evidence-unresolved').filter((item) => item.week_start_utc < week);
  if (old.length >= 21) throw new Error('prior evidence backlog');
  for (const evidence of old) {
    const call = cadenceCaller(deps, target, evidence.week_start_utc);
    const result = evidence.category && typeof deps.discoverEvidence === 'function'
      ? deps.discoverEvidence(evidence, evidence.category, false) : { state: 'empty' };
    if (result.state === 'pending') throw new Error('prior evidence publication pending');
    call('evidence-state', ['--intent-fingerprint', evidence.intent_fingerprint, '--token', evidence.claim_token, '--state', 'closed']);
  }
}

function continueEvidence(run, evidence, allowSource) {
  const { deps, call } = run;
  const fingerprint = evidence.intent_fingerprint;
  const setState = (state) => call('evidence-state', ['--intent-fingerprint', fingerprint, '--token', evidence.claim_token, '--state', state]);
  if (!evidence.category || typeof deps.discoverEvidence !== 'function') { setState('closed'); return { state: 'closed' }; }
  let discovery;
  try { discovery = deps.discoverEvidence(evidence, evidence.category, allowSource); }
  catch (error) { if (evidence.state === 'claimed') setState('pending'); throw error; }
  if (discovery?.state === 'pending') { if (evidence.state === 'claimed') setState('pending'); return { state: 'pending' }; }
  if (discovery?.state !== 'smoked' || !Array.isArray(discovery.verifiedSlugs) || !discovery.verifiedSlugs.length) {
    setState('closed'); return { state: 'closed' };
  }
  const fresh = deps.exportSnapshot();
  const liveSlugs = discovery.submissionId != null && typeof deps.evidenceLive === 'function'
    ? deps.evidenceLive(discovery.submissionId) : discovery.verifiedSlugs;
  const original = call('status').attempts.find((item) => item.idempotency_key === evidence.original_key);
  const entry = queueEntries(run, fresh).find((item) => item.key === original?.topic_key);
  const consumed = new Set([...run.consumed].filter((item) => item !== fingerprint));
  const rebuilt = entry ? blogCandidate(run, entry, fresh, { consumed }) : { skip: 'intent-missing' };
  if (rebuilt.skip || rebuilt.title !== evidence.original_title || rebuilt.fingerprint !== fingerprint
    || rebuilt.pack.fingerprint === evidence.original_digest
    || !deps.modules.verifySourcePack(rebuilt.pack, { businesses: fresh.businesses, posts: fresh.posts, services: fresh.services, topics: fresh.topics, now: deps.now() }).ok
    || !rebuilt.pack.sources.some((source) => discovery.verifiedSlugs.includes(source.id) && liveSlugs.includes(source.id))) {
    setState('closed'); return { state: 'closed' };
  }
  if (call('count').contentCount >= CADENCE.contentGoal || run.budget < 1) { setState('closed'); return { state: 'closed' }; }
  const status = call('status');
  const used = new Set(status.attempts.filter((attempt) => attempt.lane === 'content').map((attempt) => Number(attempt.slot_number)));
  const retrySlot = [1, 2, 3, 4].find((number) => !used.has(number));
  if (!retrySlot) { setState('closed'); return { state: 'closed' }; }
  if (evidence.state !== 'verified') setState('verified');
  const reserved = call('reserve', ['--lane', 'content', '--slot-number', retrySlot, '--owner', run.owner, '--lease-seconds', CADENCE.leaseSeconds]);
  if (!reserved.reserved) return { state: 'held' };
  try {
    run.budget -= 1;
    const result = attemptBlogIntent(run, retrySlot, reserved.token, rebuilt, fresh, null, evidence);
    if (result.state === 'closed') setState('closed');
    return result;
  } finally {
    call('release', ['--lane', 'content', '--slot-number', retrySlot, '--token', reserved.token]);
  }
}

function handleEvidenceRefusal(run, refusal) {
  if (run.prepareOnly || run.evidencePassUsed || run.call('count').contentCount >= CADENCE.contentGoal) return { state: 'closed' };
  run.evidencePassUsed = true;
  const { candidate, snapshot, key } = refusal;
  if (!run.deps.modules.verifySourcePack(candidate.pack, { businesses: snapshot.businesses, posts: snapshot.posts,
    services: snapshot.services, topics: snapshot.topics, now: run.deps.now() }).ok) return { state: 'closed' };
  const category = evidenceCategory(candidate.pack, snapshot);
  const claim = run.call('evidence-claim', ['--intent-fingerprint', candidate.fingerprint, '--original-key', key,
    '--original-title', candidate.title, ...(category ? ['--category', category] : [])]);
  if (!claim.claimed) return { state: 'closed' };
  return continueEvidence(run, claim.evidence, true);
}

export function runWeeklyBlog({ target, slot, request = {}, deps }) {
  const now = deps.now();
  const week = deps.modules.weekStartUtc(now);
  const prepareOnly = request.prepareOnly === true;
  if (prepareOnly && ![1,2].includes(now.getUTCDay())) throw new Error('held preparation requires Monday/Tuesday');
  if (!prepareOnly) evaluatePriorWeek(deps, target, week, now);
  const closures = parseJson(deps.cli(['held-expire', '--target', target, '--actor', `runner:weekly-blog#${slot}`]).stdout);
  deps.log('held-expired', { count: closures.length });
  if (prepareOnly && cadenceCaller(deps, target, week)('unresolved', ['--lane', 'content', '--limit', '21'])
    .some((attempt) => attempt.week_start_utc < week)) throw new Error('prior content publication pending');
  const remainingBudget = prepareOnly ? CADENCE.generationsPerRun : recoverPriorContent(deps, target, slot, week);
  if (!prepareOnly) recoverPriorEvidence(deps, target, week);
  const call = cadenceCaller(deps, target, week);
  const count = call('count');
  deps.log('cadence-count', { week, contentCount: count.contentCount });
  const content = call('status').attempts.filter((attempt) => attempt.lane === 'content');
  const reserves = call('reserve-budget');
  // All-time, target-scoped consumed intents from the DB (plus live-post duplicates
  // inside checkTopicGroundability); never local state.
  const consumed = new Set(call('consumed'));
  const run = {
    deps, call, target, slot, week, request, prepareOnly, kind: 'blog', lane: 'content', policy: prepareOnly ? { phase: 'prepare', reserveAllowed: false } : dayPolicy(now),
    actor: `runner:weekly-blog#${slot}`, owner: `runner:weekly-blog:${target}:${slot}`,
    consumed, weekFingerprints: new Set(content.map((attempt) => attempt.intent_fingerprint)),
    budget: remainingBudget, reserveLeft: Math.max(0, CADENCE.reservePerWeek - reserves.used),
    reserveSourceIds: new Set(), skipped: new Set(),
    reservedCategories: new Set(reserves.categories),
    evidencePassUsed: false,
  };
  for (const evidence of prepareOnly ? [] : call('evidence-list')) {
    if (evidence.state === 'retry') continue;
    run.evidencePassUsed = true;
    const resumed = continueEvidence(run, evidence, false);
    if (['pending','held','uncounted','deferred'].includes(resumed.state)) throw new Error('evidence publication pending');
  }
  // Weekly discovery tops up toward sixteen. Extra source calls require low
  // water, so an evidence ceiling between eight and sixteen adds no spend.
  // Export again only after the trusted discovery
  // submission has passed its own gate/smoke. Empty discovery remains a deficit.
  if (!request.topic) {
    const before = observeTopicSupply({ target, week, deps, measure: () => eligibleInventory(run, deps.exportSnapshot()) });
    deps.log('cadence-inventory', { week, ...before });
    if (!prepareOnly && before.complete && before.low && typeof deps.replenish === 'function') {
      try { deps.replenish(week, { snapshot: deps.exportSnapshot(), consumed: [...new Set([...consumed, ...run.weekFingerprints])] }); }
      catch (error) { deps.log('cadence-inventory-replenish-failed', { week, reason: failureReason(error), ...error?.cliFailure }); }
      // Discovery may have written a queue file without passing its trusted
      // gate. Export restores the DB snapshot before any blog generator spend.
      const after = observeTopicSupply({ target, week, deps, measure: () => eligibleInventory(run, deps.exportSnapshot()) });
      deps.log('cadence-inventory-recheck', { week, ...after });
    }
  }
  if (count.contentCount >= CADENCE.contentGoal) {
    for (const attempt of content.filter(a => a.submission_id && isOpen(a))) {
      const sub = parseJson(deps.cli(['show', '--submission', String(attempt.submission_id), '--target', target]).stdout).submission;
      if (['preparing','prepared'].includes(sub.state)) deps.cli(['held-close', '--submission', String(attempt.submission_id), '--target', target, '--actor', run.actor, '--reason', 'held-cancelled']);
    }
    return { cadenceMet: true, noChanges: true, contentCount: count.contentCount, ...(prepareOnly ? { prepareOnly, preparedCount: 0 } : {}) };
  }
  deps.log('cadence-plan', { week, phase: run.policy.phase, reserveAllowed: run.policy.reserveAllowed });
  const live = new Set(count.content.map((item) => Number(item.submissionId)));
  let have = count.contentCount;
  let pending = false;
  let uncounted = false;
  let late = false;
  let lastId = null;
  let preparedCount = 0;
  // Evidence retries can occupy slots beyond the goal-driven loop. Reconcile
  // them first under their original key, including after a week rollover.
  for (const attempt of prepareOnly ? [] : content.filter((item) => Number(item.slot_number) > 2 && !isBackfillSlot(item.slot_number) && isOpen(item))) {
    const result = processContentSlot(run, Number(attempt.slot_number), { resumeOnly: true });
    if (result.state === 'pending' || result.state === 'deferred' || result.state === 'uncounted') pending = true;
    if (result.state === 'late-smoke') late = true;
  }
  // Slots 1..2; a consumed slot whose post left the live count (unpublish,
  // supersede) is final, so catch-up opens the next slot number instead.
  let consumedSlots = 0;
  for (let slotNumber = 1; slotNumber <= (prepareOnly ? 2 : Math.min(CADENCE.maxContentSlot, CADENCE.contentGoal + consumedSlots)) && have < CADENCE.contentGoal; slotNumber++) {
    let result = processContentSlot(run, slotNumber);
    if (result.refusal) {
      result = handleEvidenceRefusal(run, result.refusal);
      // Closing/declining evidence does not consume the remaining candidate budget.
      if (result.state === 'closed') result = processContentSlot(run, slotNumber);
    }
    if (result.id != null) lastId = result.id;
    if (result.prepared) preparedCount++;
    if (result.state === 'consumed' && !live.has(result.consumedId)) consumedSlots += 1;
    if (result.state === 'counted') {
      if (!live.has(Number(result.id))) have += 1;
    } else if (result.state === 'late-smoke') {
      late = true;
      break;
    } else if (['uncounted', 'pending', 'held', 'deferred'].includes(result.state)) {
      // In flight elsewhere, awaiting propagation or alias: never open a replacement.
      if (!live.has(Number(result.id))) have += 1;
      if (result.state === 'uncounted') uncounted = true;
      if (result.state === 'pending' || result.state === 'deferred') pending = true;
    }
  }
  // Only the DB count for this week decides success; local smoke state never does.
  const final = call('count');
  deps.log('cadence-count', { week, contentCount: final.contentCount });
  if (prepareOnly && final.contentCount + preparedCount >= CADENCE.contentGoal) return { prepareOnly, preparedCount, contentCount: final.contentCount, id: lastId };
  if (!prepareOnly && final.contentCount + preparedCount >= CADENCE.contentGoal && preparedCount) return { contentCount: final.contentCount, heldCount: preparedCount, reason: 'held-for-scheduled-release', id: lastId };
  if (final.contentCount >= CADENCE.contentGoal) return { cadenceMet: true, id: lastId, contentCount: final.contentCount };
  const deficit = (reason) => Object.assign(new Error(reason), {contentCount:final.contentCount});
  if (late) throw deficit('late smoke; old week missed');
  if (uncounted) throw deficit('smoked but not counted for week');
  if (pending) throw deficit('publish or propagation pending');
  if (run.policy.phase === 'final') {
    deps.log('weekly-content-miss', { week, contentCount: final.contentCount, dbOnlyContentCount: final.dbOnly?.contentCount ?? null });
    throw deficit('weekly content missed');
  }
  deps.log('cadence-deficit', { week, contentCount: final.contentCount, phase: run.policy.phase });
  throw deficit('cadence content deficit');
}

// These are the seven explicitly requested historical labels, not publish
// dates. High slot numbers share the existing fenced cadence ledger without
// consuming the regular slot 1..4 attempt budget. Their live posts count only
// as historical label receipts, never toward weekly cadence or missed alerts.
const isBackfillSlot = (number) => Number(number) >= 101 && Number(number) <= 107;
export const OCTOBER_BACKFILL = Object.freeze(['2026-10-01', '2026-10-05', '2026-10-08', '2026-10-12', '2026-10-15', '2026-10-19', '2026-10-22']);

function backfillExhausted(attempts) {
  return attempts.length > 0 && !isOpen(attempts.at(-1))
    && attempts.filter((item) => !String(item.topic_key).startsWith('reserve:')).length >= CADENCE.normalPerSlot;
}
function noteBackfillExhausted(deps, target, row) {
  // Ordering is derived from the durable attempt ledger. This private marker
  // only dedupes the diagnostic/alert across scheduled runs and restarts.
  const dir = path.join(deps.stateRoot, 'backfill-exhausted', target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let fd;
  try { fd = fs.openSync(path.join(dir, `${row.label}.json`), 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try { fs.writeSync(fd, JSON.stringify({ label: row.label, slot: row.slotNumber }) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  deps.log('october-backfill-exhausted', { label: row.label, week: row.week, slot: row.slotNumber });
  deps.onBackfillExhausted?.(row.label);
}

export function runOctoberBackfill({ target, slot, request = {}, deps }) {
  if (request.topic || request.dryRun) throw new Error('backfill options unsupported');
  const now = deps.now();
  if (now < new Date('2026-10-22T00:00:00Z')) throw new Error('backfill not due');
  const rows = OCTOBER_BACKFILL.map((label, index) => {
    const week = deps.modules.weekStartUtc(new Date(`${label}T00:00:00Z`));
    const call = cadenceCaller(deps, target, week);
    const slotNumber = 101 + index;
    const attempts = call('status').attempts.filter((item) => item.lane === 'content' && Number(item.slot_number) === slotNumber).sort(byOrdinal);
    return { label, week, call, slotNumber, attempts, latest: attempts.at(-1) };
  });
  let lastSmoke = 0;
  for (const row of rows) {
    for (const attempt of row.attempts.filter((item) => item.submission_id != null)) {
      const submission = parseJson(deps.cli(['show', '--submission', String(attempt.submission_id), '--target', target]).stdout).submission;
      const smoked = Date.parse(submission?.smoke_passed_at ?? '');
      if (Number.isFinite(smoked)) lastSmoke = Math.max(lastSmoke, smoked);
    }
  }
  let budget = CADENCE.generationsPerRun;
  for (const row of rows) {
    if (['consumed', 'late-smoked'].includes(row.latest?.outcome)) continue;
    if (backfillExhausted(row.attempts)) {
      noteBackfillExhausted(deps, target, row);
      continue;
    }
    // An unfinished publication always resumes its original key. Before starting
    // another post, require a new UTC date after the last trusted smoke receipt.
    if (lastSmoke && new Date(lastSmoke).toISOString().slice(0, 10) >= now.toISOString().slice(0, 10) && (!row.latest || !isOpen(row.latest))) return { noChanges: true, reason: 'october-backfill-wait' };
    if (budget < 1) return { noChanges: true, reason: 'october-backfill-deferred' };
    const consumed = new Set(row.call('consumed'));
    // Charge both the historical ledger week and the real attempt-creation week.
    // Rejected attempts still spend the cap; a new day does not reset it.
    const historicalReserves = row.call('reserve-budget');
    const actualReserves = cadenceCaller(deps, target, deps.modules.weekStartUtc(now))('reserve-budget');
    const run = {
      deps, ...row, target, slot, request, kind: 'blog', lane: 'content', policy: { phase: 'backfill', reserveAllowed: true },
      actor: `runner:october-blog-backfill#${slot}`, owner: `runner:october-blog-backfill:${target}:${slot}`,
      consumed, weekFingerprints: new Set(row.call('status').attempts.filter((item) => item.lane === 'content').map((item) => item.intent_fingerprint)),
      budget, reserveLeft: Math.max(0, CADENCE.reservePerWeek - Math.max(historicalReserves.used, actualReserves.used)),
      reserveSourceIds: new Set(), reservedCategories: new Set([...historicalReserves.categories, ...actualReserves.categories]), skipped: new Set(),
      evidencePassUsed: false, // Return grounded refusals; backfill ends the run without evidence discovery.
    };
    deps.log('october-backfill-slot', { label: row.label, week: row.week, slot: row.slotNumber });
    const result = processContentSlot(run, row.slotNumber);
    budget = run.budget;
    if (result.state === 'exhausted') {
      const attempts = row.call('status').attempts.filter((item) => item.lane === 'content' && Number(item.slot_number) === row.slotNumber).sort(byOrdinal);
      if (backfillExhausted(attempts)) {
        noteBackfillExhausted(deps, target, row);
        continue;
      }
    }
    if (!['counted', 'late-smoke', 'consumed'].includes(result.state)) throw new Error('backfill publication incomplete');
    deps.log('october-backfill-published', { label: row.label, id: result.id ?? result.consumedId, publishedDate: now.toISOString().slice(0, 10) });
    return { id: result.id ?? result.consumedId, reason: 'october-backfill-published' };
  }
  return { noChanges: true, reason: 'october-backfill-complete' };
}

// ---------------------------------------------------------------------------
// weekly-roundup (on-demand, staging-only; docs/specs/weekly-roundup-v2.md §10).
// The per-target mode comes from the pinned tree's scripts/content/roundup-mode.mjs.
// Writer contract: roundup-v2-run.mjs --collect --out --now, then
// --run <collect> --out <out> --root <repo> --now [--dry-run], always writing
// <out>/result.json {pipeline:'structured-v2', isoWeek, slug, now, packDigest,
// verifyDigest, decision, units, coreUnits, coreAnchorUnits, published, census}
// and <out>/pack.json {isoWeek, now, units, stillInEffect, signals, forms}; it
// appends one data/posts.json post only for a `publish` decision without
// --dry-run. The runner enforces post identity and the §7 floor; the trusted
// submit re-verifies everything at T_submit.
// ---------------------------------------------------------------------------
const HEX64 = /^[0-9a-f]{64}$/;
const isIsoInstant = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const ROUNDUP_V2_RUN = 'scripts/news-pilot/roundup-v2-run.mjs';
const ROUNDUP_IG_REFETCH = 'scripts/news-pilot/ig-refetch.mjs';
const ROUNDUP_MIN_UNITS = 3;
// Before any collection/reasoning/writing: at most two spending opportunities
// per target/UTC ISO week, including holds, crashes and census-only runs.
export const ROUNDUP_MODEL_ATTEMPTS_PER_WEEK = 2;

function censusCounts(census) {
  if (!census || typeof census !== 'object' || Array.isArray(census)) return {};
  const counts = Object.fromEntries(Object.entries(census).filter(([key, value]) => /^[a-zA-Z0-9_]{1,40}$/.test(key) && Number.isInteger(value) && value >= 0).slice(0, 20));
  const reasons = census.byReason && typeof census.byReason === 'object' && !Array.isArray(census.byReason)
    ? Object.fromEntries(Object.entries(census.byReason).filter(([key, value]) => /^[a-z0-9-]{1,40}$/.test(key) && Number.isInteger(value) && value >= 0).slice(0, 20)) : {};
  return Object.keys(reasons).length ? { ...counts, byReason: reasons } : counts;
}

// Bounded hold census: counts and top reasons only; never URLs or evidence text.
function holdCensus(result, edition = null) {
  const counts = censusCounts({ ...result?.census, byReason: { ...result?.census?.byReason,
    ...edition?.exclusionCounts, ...edition?.reasonCounts } });
  for (const key of ['units', 'coreUnits', 'coreAnchorUnits']) if (Number.isInteger(result?.[key]) && result[key] >= 0) counts[key] = result[key];
  const reasons = (Array.isArray(result?.reasons) ? result.reasons : []).filter((reason) => typeof reason === 'string' && /^[a-z0-9-]{1,40}$/.test(reason)).slice(0, 5);
  if (reasons.length) counts.byReason = { ...(counts.byReason ?? {}), ...Object.fromEntries(reasons.map((reason) => [reason, counts.byReason?.[reason] ?? 1])) };
  return counts;
}

function alreadyPublishedRoundup(result, { exportedPosts, generatedPosts, week, slotSlug, modules }) {
  if (result?.decision !== 'already-published') return false;
  const edition = modules.isoWeekOf(`${week}T00:00:00.000Z`).isoWeek;
  const slug = modules.roundupSlug(edition);
  if (result.pipeline !== 'structured-v2' || result.published !== false || result.technicalFailure !== false
    || result.isoWeek !== edition || result.slug !== slug || slotSlug !== slug
    || !isIsoInstant(result.now) || modules.isoWeekOf(result.now).isoWeek !== edition
    || !Array.isArray(exportedPosts) || !exportedPosts.some((post) => post.slug === slug)
    || !isDeepStrictEqual(exportedPosts, generatedPosts)) throw new Error('roundup artifact inconsistent');
  return true;
}

// Returns {hold:true, census} for a consistent structured-v2 hold, {post, result,
// pack} for a submit-ready v2 roundup, or throws a safe refusal. No DB writes.
export function validateRoundupOutput({ out, exportedPosts, generatedPosts, week, slotSlug, modules }) {
  let result;
  let pack;
  try {
    result = readBoundedJson(path.join(out, 'result.json'), CADENCE.artifactMaxBytes);
  } catch { throw new Error('roundup artifact invalid'); }
  if (alreadyPublishedRoundup(result, { exportedPosts, generatedPosts, week, slotSlug, modules })) return { alreadyPublished: true };
  try { pack = readBoundedJson(path.join(out, 'pack.json'), CADENCE.artifactMaxBytes); }
  catch { throw new Error('roundup artifact invalid'); }
  if (result?.decision === 'technical-failure') throw new Error('roundup model technical failure');
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.pipeline !== 'structured-v2'
    || typeof result.published !== 'boolean' || !['publish', 'hold'].includes(result.decision)
    || !pack || typeof pack !== 'object' || Array.isArray(pack) || !Array.isArray(pack.units)
    || !Array.isArray(generatedPosts)) throw new Error('roundup artifact invalid');
  const existing = new Set(exportedPosts.map((post) => post?.slug));
  const kept = generatedPosts.filter((post) => existing.has(post?.slug)).length;
  const added = generatedPosts.filter((post) => typeof post?.slug === 'string' && post.slug && !existing.has(post.slug));
  if (kept !== exportedPosts.length || generatedPosts.length !== exportedPosts.length + added.length) throw new Error('roundup artifact inconsistent');
  if (result.decision === 'hold') {
    if (result.published !== false || added.length !== 0) throw new Error('roundup artifact inconsistent');
    const edition = modules.summarizeRoundupCensus(result);
    return { hold: true, census: holdCensus(result, edition), edition };
  }
  if (result.published !== true || added.length !== 1 || !Number.isInteger(result.units) || result.units < ROUNDUP_MIN_UNITS
    || !Number.isInteger(result.coreAnchorUnits) || result.coreAnchorUnits < 1 || pack.units.length !== result.units
    || !HEX64.test(result.verifyDigest ?? '')) throw new Error('roundup artifact inconsistent');
  const [post] = added;
  let expectedWeek;
  let expectedSlug;
  try { expectedWeek = modules.isoWeekOf(`${week}T00:00:00.000Z`).isoWeek; expectedSlug = modules.roundupSlug(expectedWeek); }
  catch { throw new Error('roundup artifact inconsistent'); }
  if (result.isoWeek !== expectedWeek || !isIsoInstant(result.now) || modules.isoWeekOf(result.now).isoWeek !== expectedWeek
    || result.slug !== expectedSlug || result.slug !== slotSlug || post.slug !== result.slug || post.category !== 'news') throw new Error('roundup artifact inconsistent');
  if (!post.roundupCoverage || modules.roundupCoverageErrors(post).length) throw new Error('roundup artifact inconsistent');
  if (!HEX64.test(result.packDigest ?? '') || modules.roundupPackDigest(pack) !== result.packDigest) throw new Error('roundup artifact inconsistent');
  const edition = modules.summarizeRoundupCensus(result);
  return { hold: false, result, pack, post, census: holdCensus(result, edition), edition };
}

function roundupArtifactDir(deps, target, week, digest) {
  return path.join(deps.stateRoot, 'roundup-attempts', `${target}-${week}-${digest.slice(0, 32)}`);
}

// Keep the exact validated artifacts per pack digest so a crash-before-submit
// can resubmit the SAME key/intent instead of burning a new ordinal. Snapshots
// the pack cites (by content address) are retained with it (§8).
function persistRoundupArtifacts(dir, out, snapshotId, deps, snapshotsDir = null) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['result.json', 'pack.json']) fs.copyFileSync(path.join(out, name), path.join(dir, name));
  fs.copyFileSync(path.join(deps.repo, 'data', 'posts.json'), path.join(dir, 'posts.json'));
  fs.writeFileSync(path.join(dir, 'snapshot.json'), `${JSON.stringify({ snapshotId })}\n`, { mode: 0o600 });
  if (!snapshotsDir || !fs.existsSync(snapshotsDir)) return;
  const cited = new Set(fs.readFileSync(path.join(out, 'pack.json'), 'utf8').match(/[0-9a-f]{64}/g) ?? []);
  for (const source of fs.readdirSync(snapshotsDir, { withFileTypes: true })) {
    if (!source.isDirectory() || !/^[a-z0-9:_-]{1,80}$/i.test(source.name)) continue;
    for (const file of fs.readdirSync(path.join(snapshotsDir, source.name), { withFileTypes: true })) {
      const match = /^([0-9a-f]{64})\.(json|html)$/.exec(file.name);
      if (!file.isFile() || !match || !cited.has(match[1])) continue;
      const target = path.join(dir, 'snapshots', source.name);
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(snapshotsDir, source.name, file.name), path.join(target, file.name));
      fs.chmodSync(path.join(target, file.name), 0o600);
    }
  }
}

// Instagram units are re-verified at submit only from a runner-owned re-fetch
// file written by the source-only helper under sourceEnv('weekly-roundup'); the
// provider token never reaches the trusted submit, the generator or the gate.
const isInstagramSignal = (signal) => typeof signal?.sourceId === 'string' && (signal.sourceId === 'rv2-instagram' || signal.sourceId.startsWith('ig:'));
function packCitesInstagram(dir) {
  try { return (readBoundedJson(path.join(dir, 'pack.json'), CADENCE.artifactMaxBytes).signals ?? []).some(isInstagramSignal); }
  catch { return false; }
}
function refreshInstagram(deps, dir) {
  if (!packCitesInstagram(dir)) return [];
  const file = path.join(dir, 'ig-refetch.json');
  fs.rmSync(file, { force: true });
  try {
    deps.source(ROUNDUP_IG_REFETCH, ['--pack', path.join(dir, 'pack.json'), '--out', file]);
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    deps.log('roundup-ig-refetch', { ok: fs.existsSync(file) });
  } catch (error) {
    // Submit still runs and refuses the Instagram units (§10.3 step 5).
    deps.log('roundup-ig-refetch-failed', { reason: failureReason(error) });
  }
  return ['--ig-refetch', file];
}

function submitRoundup(run, token, key, dir) {
  const { deps, call } = run;
  const fail = (reason) => {
    call('outcome', ['--idempotency-key', key, '--token', token, '--outcome', 'failed-before-submit']);
    deps.log('cadence-attempt-failed', { lane: 'roundup', reason });
    throw new Error('roundup submit refused');
  };
  const igArgs = refreshInstagram(deps, dir);
  let submitted;
  try { submitted = parseJson(deps.cli(['submit', '--dir', '.', '--kind', 'roundup', '--roundup-out', dir, ...igArgs, '--idempotency-key', key, '--actor', run.actor]).stdout); }
  catch (error) {
    if (['cli-validation', 'cli-conflict'].includes(error?.cliFailure?.reason)) fail('submit-refused');
    throw error;
  }
  if (submitted.submissionId == null) fail('no-submission');
  deps.log('submission', { id: submitted.submissionId });
  call('attach', ['--idempotency-key', key, '--token', token, '--submission-id', submitted.submissionId]);
  call('renew', ['--lane', 'roundup', '--slot-number', 1, '--token', token, '--lease-seconds', CADENCE.leaseSeconds]);
  const gate = gateState(deps, run.target, submitted.submissionId, run.actor);
  return { state: settleAttempt(deps, run, key, token, submitted.submissionId, gate), id: submitted.submissionId };
}

function retryRoundupAttempt(run, token, attempt, slotSlug) {
  const { deps } = run;
  const snapshot = deps.exportSnapshot();
  const dir = roundupArtifactDir(deps, run.target, run.week, attempt.source_pack_digest);
  let saved = null;
  try { saved = readBoundedJson(path.join(dir, 'snapshot.json'), 4096); } catch { /* no retained artifacts */ }
  if (saved?.snapshotId && saved.snapshotId === snapshot.snapshotId) {
    let reusable = false;
    try {
      fs.copyFileSync(path.join(dir, 'posts.json'), path.join(deps.repo, 'data', 'posts.json'));
      const checked = validateRoundupOutput({ out: dir, exportedPosts: snapshot.posts, generatedPosts: readBoundedJson(path.join(deps.repo, 'data', 'posts.json'), CADENCE.postsMaxBytes), week: run.week, slotSlug, modules: deps.modules });
      reusable = !checked.hold && checked.result.packDigest === attempt.source_pack_digest;
    } catch { /* retained artifacts are missing or invalid */ }
    if (reusable) return submitRoundup(run, token, attempt.idempotency_key, dir);
  }
  run.call('outcome', ['--idempotency-key', attempt.idempotency_key, '--token', token, '--outcome', 'failed-before-submit']);
  deps.log('cadence-attempt-failed', { lane: 'roundup', reason: 'retry-artifacts-changed' });
  return { state: 'closed' };
}

// One v2 pipeline pass for this slot. Collection is reused only within the same
// slot (crash resume); a later slot re-collects fresh signals.
function claimRoundupModelAttempt({ deps, target, slot, now }) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(target)) throw new Error('invalid roundup target');
  const editionId = deps.modules.isoWeekOf(now).isoWeek;
  const dir = path.join(deps.stateRoot, 'roundup-model-attempts', target, editionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let attempt = 1; attempt <= ROUNDUP_MODEL_ATTEMPTS_PER_WEEK; attempt++) {
    let fd;
    try { fd = fs.openSync(path.join(dir, `${attempt}.json`), 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    // A crash or partial write still consumes this opportunity. Never reclaim
    // it automatically: an unknown provider outcome may already be billable.
    try { fs.writeFileSync(fd, JSON.stringify({ version: 1, target, editionId, slot, at: now.toISOString(), attempt }) + '\n'); }
    finally { fs.closeSync(fd); }
    deps.log('roundup-model-attempt', { editionId, attempt, limit: ROUNDUP_MODEL_ATTEMPTS_PER_WEEK });
    return true;
  }
  deps.log('roundup-model-attempt-cap', { editionId, limit: ROUNDUP_MODEL_ATTEMPTS_PER_WEEK });
  return false;
}

function runRoundupPipeline({ deps, target, slot, now, dryRun }) {
  if (!claimRoundupModelAttempt({ deps, target, slot, now })) return { capped: true };
  const runDir = path.join(deps.stateRoot, 'roundup', slot);
  const collect = path.join(runDir, 'collect');
  const out = path.join(runDir, 'out');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.rmSync(out, { recursive: true, force: true });
  if (!fs.existsSync(path.join(collect, 'signals.jsonl')))
    deps.source(ROUNDUP_V2_RUN, ['--collect', '--out', collect, '--now', now.toISOString(), '--target', target]);
  deps.source(ROUNDUP_V2_RUN, ['--run', collect, '--out', out, '--root', deps.repo, '--now', now.toISOString(), '--target', target, ...(dryRun ? ['--dry-run'] : [])]);
  return { out, snapshots: path.join(collect, 'snapshots') };
}

function censusOnlyRoundup({ target, slot, deps, now, week, mode }) {
  // No reservation, attempt or submit. Even if the writer mistakenly accepts an
  // item, its dry run cannot append a post; independently verify the exported
  // posts stayed byte-identical.
  const snapshot = deps.exportSnapshot();
  const slotSlug = deps.modules.roundupSlug(deps.modules.isoWeekOf(now).isoWeek);
  if (snapshot.posts.some((post) => post.slug === slotSlug)) return { noChanges: true, reason: 'roundup-already-published', week };
  const postsFile = path.join(deps.repo, 'data', 'posts.json');
  const before = fs.readFileSync(postsFile, 'utf8');
  const pipeline = runRoundupPipeline({ deps, target, slot, now, dryRun: true });
  if (pipeline.capped) return { noChanges: true, reason: 'roundup-model-attempt-cap', week };
  const { out } = pipeline;
  let result;
  let pack;
  try {
    result = readBoundedJson(path.join(out, 'result.json'), CADENCE.artifactMaxBytes);
  } catch { throw new Error('roundup census invalid'); }
  const generatedPosts = readBoundedJson(postsFile, CADENCE.postsMaxBytes);
  if (alreadyPublishedRoundup(result, { exportedPosts: snapshot.posts, generatedPosts, week, slotSlug, modules: deps.modules })) {
    if (fs.readFileSync(postsFile, 'utf8') !== before) throw new Error('roundup census invalid');
    return { noChanges: true, reason: 'roundup-already-published', week };
  }
  try { pack = readBoundedJson(path.join(out, 'pack.json'), CADENCE.artifactMaxBytes); }
  catch { throw new Error('roundup census invalid'); }
  if (result?.decision === 'technical-failure') throw new Error('roundup model technical failure');
  if (result?.pipeline !== 'structured-v2' || result.published !== false || !result.census || typeof result.census !== 'object' || Array.isArray(result.census)
    || !pack || !Array.isArray(pack.units) || fs.readFileSync(postsFile, 'utf8') !== before)
    throw new Error('roundup census invalid');
  const edition = deps.modules.summarizeRoundupCensus(result);
  const census = holdCensus(result, edition);
  deps.log('roundup-publication-held', { week, mode, census, edition });
  return { noChanges: true, reason: 'roundup-publication-disabled', census, week, edition };
}

// Prior-week roundup reconciliation (§10.3.1): settle up to two unresolved
// attempts from ended weeks with their ORIGINAL idempotency keys, before the
// current week is counted. Never drafts or submits an old-week edition. Resume
// reads only the DB and the idempotency lookup, so VM state loss changes nothing.
function recoverPriorRoundup(deps, target, slot, week) {
  const attempts = cadenceCaller(deps, target, week)('unresolved', ['--lane', 'roundup']);
  const prior = attempts.filter((a) => a.lane === 'roundup' && a.week_start_utc < week);
  for (const attempt of prior.slice(0, 2)) {
    const call = cadenceCaller(deps, target, attempt.week_start_utc);
    const owner = `runner:weekly-roundup:${target}:${slot}`;
    const reserved = call('reserve', ['--lane', 'roundup', '--slot-number', 1, '--owner', owner, '--lease-seconds', CADENCE.leaseSeconds]);
    if (!reserved.reserved) throw new Error('prior roundup slot held');
    const run = { deps, call, target, week: attempt.week_start_utc, kind: 'roundup', lane: 'roundup', actor: `runner:weekly-roundup#${slot}` };
    let result;
    try {
      result = resumeOpenAttempt(deps, run, attempt, reserved.token);
      if (result.state === 'no-submission') {
        call('outcome', ['--idempotency-key', attempt.idempotency_key, '--token', reserved.token, '--outcome', 'failed-before-submit']);
        deps.log('cadence-attempt-failed', { lane: 'roundup', week: attempt.week_start_utc, reason: 'prior-no-submission' });
        result = { state: 'closed' };
      }
    } finally {
      try { call('release', ['--lane', 'roundup', '--slot-number', 1, '--token', reserved.token]); }
      catch (error) { deps.log('cadence-release-failed', { lane: 'roundup', reason: error?.cliFailure?.reason ?? 'operational-error' }); }
    }
    deps.log('cadence-prior-roundup', { week: attempt.week_start_utc, state: result.state });
    if (!['closed', 'counted', 'late-smoke'].includes(result.state)) throw new Error('prior roundup publication pending');
  }
  if (prior.length > 2) throw new Error('prior roundup backlog exceeds recovery budget');
}

export function runWeeklyRoundup({ target, slot, request = {}, deps }) {
  // Refused for production here as well as in main() and the launcher.
  if (target === 'production') throw new Error('weekly-roundup is staging-only');
  if (request.dryRun || request.topic) throw new Error('weekly-roundup options unsupported');
  const mode = deps.roundupPublicationMode ?? deps.modules.roundupPublication?.[target];
  if (!['census-only', 'structured-v2'].includes(mode)) throw new Error('roundup publication disabled');
  const now = deps.now();
  const week = deps.modules.weekStartUtc(now);
  evaluatePriorWeek(deps, target, week, now);
  // census-only never reserves, attempts or submits, so it has nothing to settle.
  if (mode === 'structured-v2') recoverPriorRoundup(deps, target, slot, week);
  const call = cadenceCaller(deps, target, week);
  const count = call('count');
  deps.log('cadence-count', { week, roundupCount: count.roundupCount });
  if (count.roundupCount >= 1) return { cadenceMet: true, noChanges: true };
  if (mode === 'census-only') return censusOnlyRoundup({ target, slot, deps, now, week, mode });
  const run = { deps, call, target, week, kind: 'roundup', lane: 'roundup', actor: `runner:weekly-roundup#${slot}` };
  const reservation = call('reserve', ['--lane', 'roundup', '--slot-number', 1, '--owner', `runner:weekly-roundup:${target}:${slot}`, '--lease-seconds', CADENCE.leaseSeconds]);
  // Losers of the one-per-week roundup slot never draft a second candidate.
  if (!reservation.reserved) { deps.log('cadence-slot-held', { lane: 'roundup', holder: reservation.holder === 'self' ? 'self' : 'other' }); return { noChanges: true, reason: 'roundup-slot-held' }; }
  const token = reservation.token;
  const slotSlug = reservation.slot?.roundup_slug;
  const finish = (result) => {
    if (result.state === 'pending') throw new Error('publish or propagation pending');
    if (result.state === 'closed') throw new Error('gate blocked or rejected');
    if (result.state === 'late-smoke') throw new Error('late smoke; old week missed');
    if (result.state !== 'counted') throw new Error('smoked but not counted for week');
    return { id: result.id, success: true, cadenceMet: true };
  };
  try {
    const attempts = call('status').attempts.filter((a) => a.lane === 'roundup').sort(byOrdinal);
    const latest = attempts.at(-1);
    // count found no current-live roundup, so a consumed slot means its item was
    // unpublished/superseded. cadence.mjs cannot reopen a consumed slot: operator review.
    if (reservation.slot?.state === 'consumed' || latest?.outcome === 'consumed') {
      deps.log('roundup-consumed-not-live', { week });
      throw new Error('roundup consumed but no longer live');
    }
    if (latest && isOpen(latest)) {
      let resumed = resumeOpenAttempt(deps, run, latest, token);
      if (resumed.state === 'no-submission') resumed = retryRoundupAttempt(run, token, latest, slotSlug);
      if (resumed.state !== 'closed') return finish(resumed);
    }
    const snapshot = deps.exportSnapshot();
    if (snapshot.posts.some((post) => post.slug === slotSlug)) return { noChanges: true, reason: 'roundup-already-published', week };
    const pipeline = runRoundupPipeline({ deps, target, slot, now, dryRun: false });
    if (pipeline.capped) return { noChanges: true, reason: 'roundup-model-attempt-cap', week };
    const { out, snapshots } = pipeline;
    let generatedPosts;
    try { generatedPosts = readBoundedJson(path.join(deps.repo, 'data', 'posts.json'), CADENCE.postsMaxBytes); }
    catch { throw new Error('roundup artifact invalid'); }
    const checked = validateRoundupOutput({ out, exportedPosts: snapshot.posts, generatedPosts, week, slotSlug, modules: deps.modules });
    if (checked.alreadyPublished) return { noChanges: true, reason: 'roundup-already-published', week };
    if (checked.hold) {
      // Non-terminal hold under the §7 rule: no attempt; the slot is released so a
      // later slot this week re-collects. Only `cadence deadline` emits a missed alert.
      deps.log('roundup-hold', { week, census: checked.census, edition: checked.edition });
      return { noChanges: true, reason: 'roundup-hold', census: checked.census, week, edition: checked.edition };
    }
    const digest = checked.result.packDigest;
    const dir = roundupArtifactDir(deps, target, week, digest);
    persistRoundupArtifacts(dir, out, snapshot.snapshotId, deps, snapshots);
    let recorded;
    try { recorded = call('attempt', ['--lane', 'roundup', '--slot-number', 1, '--token', token, '--intent-fingerprint', digest, '--topic-key', checked.result.slug, '--source-pack-digest', digest]); }
    catch (error) {
      if (error?.cliFailure?.reason === 'cli-validation') throw new Error('roundup intent already attempted');
      throw error;
    }
    if (recorded.existing) throw new Error('cadence attempt already open');
    deps.log('cadence-attempt', { lane: 'roundup', units: checked.pack.units.length, census: checked.census });
    return finish(submitRoundup(run, token, recorded.idempotencyKey, dir));
  } finally {
    try { call('release', ['--lane', 'roundup', '--slot-number', 1, '--token', token]); }
    catch (error) { deps.log('cadence-release-failed', { lane: 'roundup', reason: error?.cliFailure?.reason ?? 'operational-error' }); }
  }
}

// The runner is installed standalone (/usr/local/libexec), so trusted helpers are
// loaded from the pinned, freshly checked-out repo, never from scratch.
export async function trustedModules(root) {
  const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
  const [cadence, queue, pack, evidence, roundup, roundupMode, validate, redirectModule] = await Promise.all([
    load('scripts/content/cadence.mjs'), load('scripts/automation/topic-queue.mjs'), load('scripts/automation/blog-source-pack.mjs'),
    load('scripts/news-pilot/roundup-evidence.mjs'), load('scripts/news-pilot/roundup.mjs'),
    load('scripts/content/roundup-mode.mjs'), load('scripts/content/validate.mjs'),
    load('scripts/content/redirects.mjs'),
  ]);
  const redirects = await redirectModule.siteRedirects();
  return {
    rankQueuedTopics: (entries) => [...entries].sort((a, b) => (Number(queue.growthHints(b).score) || 0) - (Number(queue.growthHints(a).score) || 0)),
    weekStartUtc: cadence.weekStartUtc, checkTopicGroundability: (input) => queue.checkTopicGroundability({ ...input, redirects }), reserveGuideEligibility: queue.reserveGuideEligibility,
    evaluateTopicEligibility: (entry, input) => queue.evaluateTopicEligibility(entry, { ...input, redirects }),
    existingIntentKeys: queue.existingIntentKeys, SUPPLY: queue.SUPPLY, topicSupplyHealth: queue.topicSupplyHealth,
    buildSourcePack: pack.buildSourcePack, verifySourcePack: pack.verifySourcePack, canonicalJson: pack.canonicalJson, checkDraftAgainstPack: pack.checkDraftAgainstPack,
    roundupPackDigest: evidence.roundupPackDigest, isoWeekOf: roundup.isoWeekOf, roundupSlug: roundup.roundupSlug,
    roundupPublication: roundupMode.ROUNDUP_PUBLICATION, roundupCoverageErrors: validate.roundupCoverageErrors,
  };
}

function exportSnapshot(target, log) {
  cli(['export', '--root', '.', '--target', target]);
  logLine(log, 'export');
  const data = (name) => readJson(path.join(repo, 'data', name));
  let queue;
  try { queue = readBoundedJson(path.join(repo, 'data/topic-queue.json'), 8 * 1024 * 1024); }
  catch { queue = { topics: [], unavailable: true }; logLine(log, 'topic-supply-census-unavailable', { reason: 'unreadable-or-oversized-queue' }); }
  return {
    businesses: data('businesses.json'), posts: data('posts.json'), services: data('services.json'), topics: data('topics.json'),
    queue, snapshotId: readJson(path.join(repo, '.content-export', 'manifest.json')).snapshot_id,
  };
}

export function topicSupplyInputIdentity({ snapshot, consumed = [] }) {
  const ordered = (value) => Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])])) : value;
  const records = (values) => [...(values ?? [])].sort((a, b) => String(a.key ?? a.slug).localeCompare(String(b.key ?? b.slug)));
  return createHash('sha256').update(JSON.stringify(ordered({ queue: records(snapshot.queue?.topics), businesses: records(snapshot.businesses),
    posts: records(snapshot.posts), services: records(snapshot.services), topics: records(snapshot.topics), consumed: [...consumed].sort() }))).digest('hex');
}

// Single runner/global.lock; the outcome, not a pre-attempt weekly marker,
// suppresses repeat input. Three attempts per input and six per week bound cost.
export function claimWeeklyInventoryDiscovery(root, target, week, input = 'legacy') {
  if (!['staging', 'production'].includes(target) || !/^\d{4}-\d{2}-\d{2}$/.test(week)) throw new Error('invalid inventory claim');
  if (!/^(?:legacy|[a-f0-9]{64})$/.test(input)) throw new Error('invalid inventory input');
  const dir = path.join(root, 'inventory-discovery', target);
  const marker = path.join(dir, `${week}-outcomes.json`);
  const state = fs.existsSync(marker) ? readBoundedJson(marker, 32768) : { target, week, attempts: [] };
  const same = state.attempts.filter((attempt) => attempt.input === input);
  const previous = same.at(-1);
  if (['running', 'pending'].includes(previous?.outcome)) return { marker, ...previous, resume: true };
  if (['success', 'empty'].includes(previous?.outcome) || same.length >= 3 || state.attempts.length >= 6) return null;
  const attempt = { input, number: state.attempts.length + 1, slot: `${week.replaceAll('-', '')}-inventory-${input.slice(0, 12)}-${state.attempts.length + 1}`, outcome: 'running' };
  state.attempts.push(attempt);
  writeInventoryState(marker, state);
  return { marker, ...attempt, resume: false };
}

function finishInventoryDiscovery(claim, outcome) {
  const state = readBoundedJson(claim.marker, 32768);
  const attempt = state.attempts.find((item) => item.number === claim.number && item.input === claim.input);
  if (!attempt) throw new Error('inventory outcome missing claim');
  attempt.outcome = outcome;
  writeInventoryState(claim.marker, state);
}

export function runInventoryRefill({ root, target, week, input, lookup: find, discover, submit }) {
  const claim = claimWeeklyInventoryDiscovery(root, target, week, input);
  if (!claim) return { noChanges: true, reason: 'inventory-input-complete-or-budget-spent' };
  let phase = 'lookup';
  try {
    const prior = find(claim.slot);
    if (prior) { finishInventoryDiscovery(claim, 'success'); return prior; }
    if (claim.resume) {
      // Crash with no durable submission: record failure, then allow a bounded
      // fresh bounded attempt instead of suppressing the week.
      finishInventoryDiscovery(claim, 'failed');
      return runInventoryRefill({ root, target, week, input, lookup: find, discover, submit });
    }
    phase = 'discovery';
    discover();
    phase = 'submission';
    const result = submit(claim.slot);
    if (!result?.success) throw new Error('inventory publication not verified');
    finishInventoryDiscovery(claim, result.id == null ? 'empty' : 'success');
    return result;
  } catch (error) {
    // Uncertain publication resumes its existing idempotency key; it must not
    // create a fresh submission while deploy/smoke/model availability is pending.
    const terminal = error?.message === 'gate blocked or rejected' || ['cli-validation', 'cli-conflict'].includes(error?.cliFailure?.reason);
    finishInventoryDiscovery(claim, phase === 'discovery' || terminal ? 'failed' : 'pending');
    throw error;
  }
}

async function cadenceDeps(job, target, slot, log, notifications = null) {
  const onFallbackJudge = notifications ? (model) => { notifications.fallbackJudge ??= model; } : null;
  return {
    repo, stateRoot, modules: await trustedModules(repo), now: () => new Date(), alertsEnabled: Boolean(process.env.SLACK_WEBHOOK_URL),
    cadenceStartWeek: process.env.CADENCE_START_ISO_WEEK,
    cli: (args, allowExit = []) => cli(args, repo, allowExit),
    log: (event, details) => {
      if (event === 'cadence-count' && notifications && Number.isSafeInteger(details.contentCount)) notifications.observedBlogs = details.contentCount;
      logLine(log, event, details);
    },
    exportSnapshot: () => exportSnapshot(target, log),
    generate: (title, heldSchedule) => generator('weekly-blog', slot, { title, ...(heldSchedule ? { heldSchedule } : {}) }, false, log),
    source: (script, args) => source(script, args, job, log),
    onTopicSupplyIncident: (incident) => { if (notifications) notifications.topicSupplyIncident = incident; },
    ...(onFallbackJudge ? { onFallbackJudge } : {}),
    replenish: (week, censusInput) => runInventoryRefill({ root: stateRoot, target, week, input: topicSupplyInputIdentity(censusInput),
      lookup: (refillSlot) => lookup('topic-discovery', target, refillSlot, log, notifications),
      discover: () => source('scripts/automation/topic-queue.mjs', ['discover', '--kind', 'blog'], 'topic-discovery', log),
      submit: (refillSlot) => submitAndGate('topic-discovery', target, refillSlot, log, [], null, notifications),
    }),
    discoverEvidence: (evidence, category, allowSource) => discoverEvidence(evidence, category, target, log, allowSource, notifications),
    evidenceLive: (submissionId) => liveBusinessSlugs(submissionId, target),
  };
}

// Refresh loop (docs/runbooks/refresh-loop.md): GSC blog rows -> `content refresh
// plan` -> per post: DB snapshot (reserve, weekly cap) -> fresh export ->
// sandboxed generator -> trusted `content refresh submit` (same-slug check,
// refresh gate, publish, deploy hook, smoke, ledger). A dry run only plans;
// an on-demand --topic names the one ranked slug to refresh.
function refreshTargetDiff(before, emitted, dataset = 'posts') {
  const fields = (post) => {
    const content = String((dataset === 'services' || dataset === 'businesses' ? post.description : post.content) ?? '');
    // Match refresh.mjs splitIntro: before the first ## heading, otherwise
    // the first paragraph. Never retain field text in the diagnostic.
    const heading = /^## /m.exec(content);
    const cut = heading ? heading.index : (content.indexOf('\n\n') >= 0 ? content.indexOf('\n\n') : content.length);
    return { title: String(post[dataset === 'services' ? 'pluralName' : dataset === 'businesses' ? 'name' : 'title'] ?? ''), description: String(post.description ?? ''), intro: content.slice(0, cut) };
  };
  const prior = fields(before), next = fields(emitted);
  return {
    generatorNoOp: JSON.stringify(before) === JSON.stringify(emitted),
    fields: Object.fromEntries(Object.keys(prior).map((field) => [field, {
      changed: prior[field] !== next[field], beforeLength: prior[field].length, afterLength: next[field].length,
    }])),
  };
}

export function refreshDeps({ target, slot, request, run, cli, export: exportData, generate, readPosts, writePosts, log, learnings = '' }) {
  const write = (name, value) => { const file = path.join(run, name); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); return file; };
  return {
    plan: () => {
      const plan = parseJson(cli(['refresh', 'plan', '--gsc', path.join(run, 'gsc.json'), '--target', target, ...(request.topic ? ['--topic', request.topic] : [])]).stdout);
      // On-demand `--topic <slug>` (staging proof): refresh only that ranked post.
      return request.topic ? { ...plan, candidates: plan.candidates.filter((c) => (c.slug === request.topic || c.url === request.topic || `${c.pageKind}/${c.slug}` === request.topic)).slice(0, 1) } : plan;
    },
    reserve: (candidate) => (request.dryRun ? { capReached: true, isoWeek: 'dry-run' }
      : parseJson(cli(['refresh', 'reserve', '--candidate', write(`candidate-${candidate.dataset ?? 'posts'}-${candidate.slug}.json`, candidate), '--target', target]).stdout)),
    generate: (snapshot, candidate) => {
      exportData();
      const before = readPosts(snapshot.dataset ?? 'posts');
      const output = generate({ title: candidate.title ?? snapshot.slug, refresh: { target, dataset: snapshot.dataset ?? 'posts', slug: snapshot.slug, query: snapshot.targetQuery ?? '', mode: snapshot.mode ?? 'full', ...(learnings ? { learnings } : {}) } });
      const posts = output?.posts ?? readPosts(snapshot.dataset ?? 'posts');
      if (!Array.isArray(posts)) throw Object.assign(new Error('refresh posts are not an array'), { reason: 'refresh-off-target' });
      const prior = new Map(before.map((post) => [post.slug, post]));
      const next = new Map(posts.map((post) => [post?.slug, post]));
      // Keep missing/duplicate targets visible to the strict CLI backstop.
      // Discard every other membership/value change, including timestamps.
      const targets = posts.filter((post) => post?.slug === snapshot.slug);
      const after = before.flatMap((post) => post.slug === snapshot.slug ? targets : [post]);
      // Scratch starts with only the target. Absent export records were never
      // available to the writer, so they are not generator removals/edits.
      const discardedOffTarget = [...next.keys()]
        .filter((slug) => slug !== snapshot.slug && !isDeepStrictEqual(prior.get(slug), next.get(slug)))
        .filter((slug) => typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(slug)).slice(0, 20);
      log('refresh-generator-output', { snapshotId: snapshot.snapshotId, discardedOffTarget });
      // Refused missing/duplicate targets leave the checkout at the export.
      // No raw generator file can reach a deploy or commit.
      const hasCandidates = targets.some((record) => Object.hasOwn(record, 'refreshCandidates'));
      writePosts(targets.length === 1 && !hasCandidates ? after : before, snapshot.dataset ?? 'posts');
      return { before, after, targetDiff: targets.length === 1 && prior.has(snapshot.slug)
        ? refreshTargetDiff(prior.get(snapshot.slug), targets[0], snapshot.dataset ?? 'posts') : null };
    },
    submit: (snapshot, generated) => {
      const result = parseJson(cli(['refresh', 'submit', '--snapshot', String(snapshot.snapshotId),
        '--before', write(`before-${snapshot.snapshotId}.json`, generated.before), '--after', write(`after-${snapshot.snapshotId}.json`, generated.after),
        '--actor', `runner:seo-improvements#${slot}`, '--target', target,
        ...(snapshot.mode === 'snippet' ? ['--candidates'] : [])], [2, 3]).stdout);
      if (result.voiceWarnings) log('lv-voice-warning', result.voiceWarnings);
      if (result.reasonCode === 'refresh-no-change') log('refresh-no-change', { snapshotId: snapshot.snapshotId, ...generated.targetDiff });
      return result;
    },
    close: ({ snapshotId, reasonCode }) => parseJson(cli(['refresh', 'close', '--snapshot', String(snapshotId), '--reason', reasonCode, '--target', target]).stdout),
    log,
  };
}

export function evaluateRefreshRun({ cli, target, log, dryRun = false }) {
  if (dryRun) return { learnings: '' };
  const result = parseJson(cli(['refresh', 'evaluate', '--target', target]).stdout);
  for (const outcome of result.outcomes ?? []) log('refresh-evaluation', outcome);
  log('refresh-evaluated', { evaluated: result.evaluated, reverted: result.reverted, won: result.won,
    deferred: result.deferred, skipped: result.skipped });
  return result;
}

async function runRefresh(target, slot, request, log, notifications) {
  const run = path.join(stateRoot, 'refresh', target, slot);
  fs.mkdirSync(run, { recursive: true, mode: 0o700 });
  const evaluation = evaluateRefreshRun({ cli: (args) => command(node, ['scripts/content/cli.mjs', ...args], { cwd: repo,
    env: { ...trustedEnv(process.env), ...childEnv(process.env, ['GOOGLE_APPLICATION_CREDENTIALS']) } }), target, dryRun: request.dryRun,
    log: (event, details) => logLine(log, event, details) });
  if (!fs.existsSync(path.join(run, 'gsc.json'))) source('scripts/content/refresh-gsc.mjs', ['--out', path.join(run, 'gsc.json')], 'seo-improvements', log);
  const { runRefreshLoop } = await import(pathToFileURL(path.join(repo, 'scripts/content/refresh.mjs')).href);
  const result = await runRefreshLoop({ deps: refreshDeps({
    target, slot, request, run, learnings: evaluation.learnings, cli: (args, allowExit = []) => cli(args, repo, allowExit),
    export: () => { cli(['export', '--root', '.', '--target', target]); logLine(log, 'export'); },
    generate: (topic) => generator('seo-improvements', slot, topic, false, log, notifications),
    readPosts: (dataset = 'posts') => readJson(path.join(repo, 'data', `${dataset}.json`)),
    writePosts: (posts, dataset = 'posts') => fs.writeFileSync(path.join(repo, 'data', `${dataset}.json`), `${JSON.stringify(posts, null, 2)}\n`),
    log: (event, details) => logLine(log, event, details),
  }) });
  if (request.dryRun) return { dryRun: true };
  return { reason: `refreshed ${result.refreshed} of ${result.attempted}`, noChanges: result.refreshed === 0 };
}

async function runJob(job, target, slot, request, log, notifications = {}) {
  if (job === 'weekly-blog-prepare' && process.env.LV_HELD_PREPARE_ENABLED !== '1') return { noChanges: true, reason: 'held-preparation-disabled' };
  if (job === 'weekly-blog' || job === 'weekly-blog-prepare' || job === 'weekly-roundup' || job === 'october-blog-backfill') {
    await runCadencePreflight(target, { log: (event, detail) => logLine(log, event, detail) });
    logLine(log, 'cadence-schema-ready');
  }
  if (job === 'weekly-growth-report') {
    const output = path.join(stateRoot, 'growth', slot);
    source('scripts/generate-weekly-growth-report.mjs', ['--out-dir', output], job, log);
    const report = readBoundedJson(path.join(output, 'weekly-growth.json'), CADENCE.artifactMaxBytes);
    const sources = Object.fromEntries(['gsc', 'posthog'].map((name) => [name, ['ok', 'unavailable'].includes(report.sources?.[name]) ? report.sources[name] : 'unknown']));
    logLine(log, 'growth-report', { sources, artifacts: ['weekly-growth.json', 'weekly-growth.md'] });
    return { report: true };
  }
  if (job === 'deploy-retry') {
    // Re-POST the deploy hook, then smoke every published-but-pending submission.
    const resumed = cli(['deploy', '--target', target], repo, [3]);
    logLine(log, 'deploy-retry', { exit: resumed.code });
    if (resumed.code === 3) throw new Error('publish or propagation pending');
    return { id: null };
  }
  if (job === 'weekly-roundup') {
    const deps = await cadenceDeps(job, target, slot, log, notifications);
    const { summarizeRoundupCensus } = await import(pathToFileURL(path.join(repo, 'scripts/news-pilot/roundup-census.mjs')).href);
    deps.modules.summarizeRoundupCensus = summarizeRoundupCensus;
    return runWeeklyRoundup({ target, slot, request, deps });
  }
  if (job === 'october-blog-backfill') {
    const deps = await cadenceDeps('weekly-blog', target, slot, log, notifications);
    deps.onBackfillExhausted = (label) => (notifications.backfillExhausted ??= []).push(label);
    return runOctoberBackfill({ target, slot, request, deps });
  }
  if (job === 'weekly-blog' || job === 'weekly-blog-prepare') {
    if (!request.dryRun) return runWeeklyBlog({ target, slot, request: { ...request, prepareOnly: job === 'weekly-blog-prepare' }, deps: await cadenceDeps('weekly-blog', target, slot, log, notifications) });
    cli(['export', '--root', '.', '--target', target]);
    logLine(log, 'export');
    const changed = generator('weekly-blog', slot, request.topic ? { title: request.topic } : null, true, log, notifications);
    return { dryRun: true, paths: changed.length };
  }
  if (job === 'topic-discovery' && !request.dryRun) {
    try {
      command(node, ['scripts/content/ledger.mjs', 'weekly'], { cwd: repo,
        env: { ...trustedEnv(process.env), ...childEnv(process.env, ['GOOGLE_APPLICATION_CREDENTIALS']) } });
      logLine(log, 'growth-ledger-updated');
    } catch { logLine(log, 'growth-ledger-failed', { reason: 'measurement unavailable; discovery continues' }); }
  }
  if (job === 'seo-improvements') return runRefresh(target, slot, request, log, notifications);
  const previous = job === 'news' && request.dryRun ? null : lookup(job, target, slot, log, notifications);
  if (previous) return job === 'topic-discovery'
    ? { ...previous, topicSupply: inspectTopicSupply({ target, deps: await cadenceDeps(job, target, slot, log, notifications) }) } : previous;
  cli(['export', '--root', '.', '--target', target]);
  logLine(log, 'export');
  if (job === 'topic-discovery') {
    inspectTopicSupply({ target, deps: await cadenceDeps(job, target, slot, log, notifications) });
    source('scripts/automation/topic-queue.mjs', ['discover'], job, log);
    const result = submitAndGate(job, target, slot, log, [], null, notifications);
    return { ...result, topicSupply: inspectTopicSupply({ target, deps: await cadenceDeps(job, target, slot, log, notifications) }) };
  }
  if (job === 'discover-businesses') {
    source('scripts/discover-businesses.mjs', ['--max=15'], job, log);
    const result = submitAndGate(job, target, slot, log, [], null, notifications);
    cli(['stats', '--alert', '--target', target]);
    return result;
  }
  if (job === 'news') {
    // Match the DB workflow: an unfinished news submission takes precedence
    // over a new draft. A dry run never resumes or publishes it.
    if (!request.dryRun) {
      const pending = parseJson(cli(['list', '--submissions', '--kind', 'news', '--state', 'open,gating', '--target', target]).stdout);
      if (pending.length) {
        for (const item of pending) gate(item.id, target, `runner:news#${slot}`, log, notifications);
        return { resumed: pending.length };
      }
      // Query only incomplete propagation, not every historical published row.
      // One filtered query avoids per-row CLI calls; the missing index/result cap is #181.
      const pendingPropagation = parseJson(cli(['pending', '--kind', 'news', '--target', target]).stdout);
      if (pendingPropagation.length) {
        const resumed = cli(['deploy', '--target', target], repo, [3]);
        logLine(log, 'news-deploy-resume', { exit: resumed.code });
        if (resumed.code === 3) throw new Error('news propagation pending');
        return { resumed: pendingPropagation.length };
      }
    }
    const run = path.join(stateRoot, 'news', slot);
    const discovery = path.join(run, 'discovery');
    const publish = path.join(run, 'publish');
    fs.mkdirSync(run, { recursive: true, mode: 0o700 });
    const baselinePath = path.join(run, 'manifest.json');
    const postsPath = path.join(run, 'posts.json');
    const currentManifest = readJson(path.join(repo, '.content-export', 'manifest.json'));
    if (fs.existsSync(baselinePath)) {
      if (readJson(baselinePath).snapshot_id !== currentManifest.snapshot_id) throw new Error('news resume snapshot changed');
    } else fs.copyFileSync(path.join(repo, '.content-export', 'manifest.json'), baselinePath);
    if (fs.existsSync(postsPath)) fs.copyFileSync(postsPath, path.join(repo, 'data', 'posts.json'));
    if (!fs.existsSync(path.join(discovery, 'candidates.json'))) source('scripts/news-pilot/run.mjs', [`--out=${discovery}`, request.dryRun ? '--dry-run' : '--no-dry-run', '--vault=/dev/null'], job, log);
    const discovered = readJson(path.join(discovery, 'candidates.json'));
    if ((discovered.meta?.sourcesOk ?? 0) < 1) throw new Error('no healthy news source');
    const generatedNow = !fs.existsSync(path.join(publish, 'result.json'));
    const publishStarted = path.join(run, 'publish-started.flag');
    if (generatedNow && fs.existsSync(publishStarted)) throw new Error('news publish interrupted; manual recovery required');
    if (generatedNow) fs.writeFileSync(publishStarted, '1', { mode: 0o600 });
    if (generatedNow) runNewsPublish({ discovery, publish, discovered, dryRun: request.dryRun, log });
    const published = readJson(path.join(publish, 'result.json'));
    logLine(log, 'news-decision', summarizeNewsDecision(published, discovered));
    if (request.dryRun) return { dryRun: true };
    if (published.published !== 1) return newsTerminalResult(published, discovered);
    if (!fs.existsSync(postsPath)) {
      if (generatedNow && fs.existsSync(path.join(repo, 'data', 'posts.json'))) {
        fs.copyFileSync(path.join(repo, 'data', 'posts.json'), postsPath);
      } else throw new Error('news post artifact missing; manual recovery required');
    }
    return submitAndGate(job, target, slot, log, ['--news-out', publish], null, notifications);
  }
  throw new Error('unknown job');
}

// Stable, non-secret failure classes that may appear in logs; anything else is
// reduced to operational-error.
export const SAFE_FAILURES = Object.freeze(new Set([
  'runner hold active', 'news resume snapshot changed', 'news post artifact missing; manual recovery required',
  'no healthy news source', 'SEO code suggestion; human PR required', 'blog generated no post', 'blog generated no submission',
  'gate blocked or rejected', 'publish or propagation pending', 'scratch output outside allowlist', 'scratch output too large',
  'generator changed pinned commit', 'weekly content missed', 'cadence content deficit', 'cadence attempt already open',
  'weekly-roundup is staging-only', 'weekly-roundup options unsupported', 'roundup artifact invalid', 'roundup artifact inconsistent',
  'roundup submit refused', 'roundup intent already attempted', 'idempotency kind mismatch', 'submission lacks smoke success',
  'smoked but not counted for week', 'late smoke; old week missed', 'roundup consumed but no longer live',
  'invalid cadence start week', 'roundup publication disabled', 'roundup census invalid', 'roundup model technical failure',
  'prior content slot held', 'prior content publication pending', 'prior content backlog exceeds recovery budget',
  'prior content smoke not current-live',
  'prior roundup slot held', 'prior roundup publication pending', 'prior roundup backlog exceeds recovery budget',
  'prior roundup smoke not current-live',
  'backfill options unsupported', 'backfill not due', 'backfill publication incomplete',
  'news model technical failure',
]));
export function failureReason(error) {
  if (error?.newsModelFailure) return 'news model technical failure';
  return error?.cliFailure?.reason ?? (error instanceof SyntaxError ? 'invalid-json' : SAFE_FAILURES.has(error?.message) ? error.message : 'operational-error');
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const [job, target, slot] = argv;
  slotKey(job, target, slot);
  const env = deps.env ?? process.env, state = deps.stateRoot ?? stateRoot, logs = deps.logRoot ?? logRoot;
  const clock = deps.now ?? (() => new Date());
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 });
  const log = path.join(logs, `${job}-${target}-${slot}.jsonl`);
  const notify = (details) => alertFailure({webhook:env.SLACK_WEBHOOK_URL,job:job === 'weekly-blog-prepare' ? 'weekly-blog' : job,target,slot,stateFile:path.join(state,'incidents.json'),
    now:clock(),log:(event,detail)=>logLine(log,event,detail),...details},deps.fetch ?? fetch);
  const terminal = (status) => logLine(log,'terminal-receipt',{version:1,target,job,slot,stage:'terminal',status});
  logLine(log, 'start', { job, target, slot });
  const notifications = {};
  try {
    if (JOBS[job].stagingOnly && target !== 'staging') throw new Error('weekly-roundup is staging-only');
    assertTarget(env, target);
    if ((deps.held ?? (() => fs.existsSync('/etc/lv-runner.hold')))()) throw new Error('runner hold active');
    const requestPath = path.join(state, 'requests', `${slot}.json`);
    const request = fs.existsSync(requestPath) ? readJson(requestPath) : {};
    const sha = (deps.checkout ?? checkout)(target, log);
    const result = await cliFailureLog.run(log, () => (deps.runJob ?? runJob)(job, target, slot, request, log, notifications));
    if (job === 'weekly-blog' && result?.cadenceMet === false) {
      const alerted = await notify({terminal:'success',reason:'cadence content deficit',cadenceMet:false,observedBlogs:result.contentCount});
      if (!alerted) logLine(log,'alert-failed');
    }
    if (job === 'weekly-roundup' && ['roundup-publication-disabled', 'roundup-hold'].includes(result?.reason)) {
      const alerted = await notify({holdCensus:result.census,holdWeek:result.week});
      logLine(log, alerted ? 'roundup-hold-alerted' : 'roundup-hold-alert-skipped', { census: result.census });
    }
    logLine(log, 'success', { sha, result: result && { id: result.id ?? null, dryRun: !!result.dryRun, noChanges: !!result.noChanges, ...(result.cadenceMet !== undefined ? { cadenceMet: result.cadenceMet } : {}), ...(typeof result.reason === 'string' ? { reason: result.reason } : {}) } });
    terminal('success');
  } catch (error) {
    const reason = failureReason(error);
    const stuckSubmissionId = Number.isSafeInteger(error?.stuckSubmissionId) && error.stuckSubmissionId > 0 ? error.stuckSubmissionId : null;
    logLine(log, 'failure', { error: reason, ...(stuckSubmissionId ? { submissionId: stuckSubmissionId } : {}), ...error?.cliFailure });
    const alerted = await notify({reason,codeSuggestion:reason === 'SEO code suggestion; human PR required',stuckSubmissionId,
      cliFailure:error?.cliFailure,observedBlogs:error?.contentCount ?? notifications.observedBlogs ?? null});
    if (!alerted) logLine(log, 'alert-failed');
    terminal('failure');
    throw new Error(`runner failed: ${job}/${target}/${slot}`);
  } finally {
    if (notifications.topicSupplyIncident) {
      const alerted = await notify({topicSupplyIncident:notifications.topicSupplyIncident});
      if (!alerted) logLine(log,'topic-supply-alert-failed');
    }
    for (const exhaustedLabel of notifications.backfillExhausted ?? []) {
      const alerted = await notify({exhaustedLabel});
      logLine(log, alerted ? 'backfill-exhausted-alerted' : 'backfill-exhausted-alert-skipped', { label: exhaustedLabel });
    }
    if (notifications.codeSuggestion) {
      const alerted = await notify({codeSuggestion:true});
      logLine(log, alerted ? 'seo-code-suggestion-notified' : 'seo-code-suggestion-alert-failed');
    }
    if (notifications.fallbackJudge) {
      // D4: a fallback-approved publish is reported through the same webhook
      // path as the runner's other alerts; it never blocks the publication.
      const alerted = await notify({fallbackJudge:notifications.fallbackJudge});
      logLine(log, alerted ? 'fallback-judge-notified' : 'fallback-judge-alert-failed', { model: notifications.fallbackJudge });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
