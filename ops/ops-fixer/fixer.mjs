#!/usr/bin/env node
// Liberty Village ops fixer: one bounded pass over recent runner logs.
//
//   node fixer.mjs [--apply] [--log-root DIR] [--state-dir DIR]
//
// Dry run unless --apply: prints the plan, writes nothing and starts nothing.
// With --apply it appends every decision to <state-dir>/actions.jsonl (the
// durable who/what/why/result record the weekly digest reads) and starts at most
// one whitelisted runner unit (see policy.mjs). Runs as root on lv-content-runner
// from lv-ops-fixer.service; no runner env file, token or DB credential is loaded.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRun } from '../weekly-digest/lib/digest.mjs';
import { planPass, unitFor } from './policy.mjs';
import { baseline, evaluateHealth } from '../weekly-digest/lib/health.mjs';
import { deliverIncident, incidentKey, readState, writeState, SAFE_CODES } from '../weekly-digest/lib/incidents.mjs';

export const LOG_ROOT = '/var/log/lv-runner';
export const STATE_DIR = '/var/lib/lv-ops-fixer';
const HOLD = '/etc/lv-runner.hold';
const MAX_LOG_BYTES = 2 * 1024 * 1024;

/** Recovery tolerates stray/torn input; health separately consumes safe counts. */
export function readRuns(logRoot, now, days = 10) {
  if (!Number.isFinite(Date.parse(now)) || !Number.isFinite(days) || days < 0) throw new Error('invalid log window');
  const diagnostics = { malformedCount: 0, badLines: 0, skippedFiles: 0, readErrors: 0 };
  const runs = [];
  Object.defineProperty(runs, 'diagnostics', { value: diagnostics });
  let names;
  try { names = fs.readdirSync(logRoot).filter((f) => f.endsWith('.jsonl')); }
  catch { diagnostics.readErrors++; return runs; }
  const since = Date.parse(now) - days * 86_400_000;
  for (const name of names) {
    const file = path.join(logRoot, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.mtimeMs < since) continue;
      if (!stat.isFile() || stat.size > MAX_LOG_BYTES) {
        diagnostics.skippedFiles++; diagnostics.malformedCount++; continue;
      }
      const run = parseRun(name, fs.readFileSync(file, 'utf8'));
      diagnostics.badLines += run?.badLines ?? 0;
      diagnostics.malformedCount += run?.badLines ?? 0;
      if (!run || !Number.isFinite(Date.parse(run.startedAt))) {
        diagnostics.skippedFiles++; diagnostics.malformedCount++; continue;
      }
      runs.push(run);
    } catch { diagnostics.readErrors++; diagnostics.skippedFiles++; }
  }
  return runs;
}

/** Every record the fixer wrote before (tolerant of a torn last line). */
export function readHistory(file) {
  let text = '';
  // Only a missing log means "no history"; any other read error must not reset budgets.
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').flatMap((line) => {
    try { const r = JSON.parse(line); return r && typeof r === 'object' && typeof r.at === 'string' ? [r] : []; } catch { return []; }
  });
}

const appendRecord = (file, record) => fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o640 });

function systemctl(args, run = spawnSync) {
  const result = run('systemctl', args, { encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, stdout: String(result.stdout ?? '') };
}

/** Production jobs whose timer is enabled, from `systemctl is-enabled lv-runner-<job>.timer`. */
export function enabledJobs(jobs, run = spawnSync, strict = false, diagnostics = {}) {
  return jobs.filter((job) => {
    const result = systemctl(['is-enabled', `lv-runner-${job}.timer`], run);
    const status = result.stdout.trim() || (result.status === 4 ? 'not-found' : '');
    if (!['enabled', 'enabled-runtime', 'disabled', 'masked', 'masked-runtime', 'static', 'indirect', 'not-found', 'linked', 'linked-runtime', 'alias', 'generated', 'transient'].includes(status)) {
      diagnostics.readErrors = (diagnostics.readErrors ?? 0) + 1;
      if (strict) throw new Error('timer state unavailable');
    }
    return status === 'enabled' || status === 'enabled-runtime';
  });
}

/** Any lv-runner@ unit active, activating or queued right now. */
export function runnerBusy(run = spawnSync, strict = false, diagnostics = {}) {
  const out = systemctl(['list-units', '--all', '--plain', '--no-legend', '--no-pager', '--state=active,activating,deactivating', 'lv-runner@*'], run);
  if (out.status !== 0) {
    diagnostics.readErrors = (diagnostics.readErrors ?? 0) + 1;
    if (strict) throw new Error('runner state unavailable');
  }
  return out.status !== 0 || out.stdout.trim().length > 0;
}

const TIMER_JOBS = ['topic-discovery', 'discover-businesses', 'news', 'weekly-growth-report', 'weekly-blog', 'october-blog-backfill', 'seo-improvements'];

/**
 * One pass. Injected `deps` keep it testable: {now, runs, history, enabledJobs,
 * held, busy, start(unit) -> {status}}. Returns {records, act, skipped, dryRun}.
 */
export function runPass({ apply = false, logFile, deps }) {
  const now = deps.now();
  const plan = planPass({ runs: deps.runs(), history: deps.history(), now, enabledJobs: deps.enabledJobs(), held: deps.held(), busy: deps.busy() });
  if (!apply) return { ...plan, dryRun: true };
  for (const record of plan.records) {
    if (record !== plan.act) appendRecord(logFile, record);
  }
  if (plan.act) {
    // Reserve first: the 'acted' row counts against the budget even if this
    // process dies between starting the unit and recording how it went.
    let unit = null;
    try { unit = unitFor(plan.act); } catch { /* recorded as failed-to-start below */ }
    plan.act.unit = unit;
    plan.act.result = 'starting';
    appendRecord(logFile, plan.act);
    let result = 'failed-to-start';
    try { if (unit && deps.start(unit).status === 0) result = 'started'; } catch { /* failed-to-start */ }
    plan.act.result = result;
    appendRecord(logFile, { at: deps.now(), run: plan.act.run, decision: 'outcome', actor: plan.act.actor, unit, result });
  }
  return { ...plan, dryRun: false };
}

/** Accepted installation baseline; never reset it during a code update. */
export function initializeFixer(stateDir, now = new Date().toISOString()) {
  const file = path.join(stateDir, 'health.json');
  if (fs.existsSync(file)) return readState(file);
  const state = baseline(now);
  writeState(file, state);
  return state;
}

// Root writes this narrow projection; the runner group can read receipts but
// cannot read or modify the private fixer journal or notifier credentials.
function publishNotificationReceipts(stateDir, state) {
  const incidents = Object.fromEntries(Object.values(state.incidents).filter(r => ['sent','unknown','sending'].includes(r.status)).map(r => [incidentKey(r), {
    target:r.target,job:r.job,slot:r.slot,stage:r.stage,status:r.status,at:r.at,
    code:SAFE_CODES.has(r.code)?r.code:'technical-failure',
  }]));
  const file = path.join(stateDir,'notification-receipts.json'), temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary,JSON.stringify({version:1,incidents})+'\n',{mode:0o640});
  fs.chownSync(temporary,-1,fs.statSync(stateDir).gid);
  fs.renameSync(temporary,file);
}

/** Retry notification separately from action history, without another job start. */
export async function notifyFixer({ stateDir, now, records = [], history = [], runs = [], incidents = [], receipts = [],
  webhook = process.env.SLACK_WEBHOOK_URL, deliver = deliverIncident, installedAt = now, activeTerminals = null }) {
  const stateFile = path.join(stateDir, 'incidents.json');
  const state = readState(stateFile);
  const remote = [...receipts, ...runs.flatMap((r) => r.incidentReceipts ?? [])].filter((r) => {
    try { incidentKey(r); return ['sent', 'unsent', 'unknown'].includes(r.status); } catch { return false; }
  });
  const pending = new Map(Object.values(state.incidents).filter((r) => r.status === 'unsent').map((r) => [incidentKey(r), r]));
  for (const receipt of remote) {
    if (receipt.status === 'unsent' && receipt.target === 'production' && Date.parse(receipt.at) >= Date.parse(installedAt)) {
      pending.set(incidentKey(receipt), receipt);
    }
  }
  for (const incident of incidents) pending.set(incidentKey(incident), incident);
  for (const record of [...history, ...records]) {
    if (!['escalated', 'budget-exhausted', 'low-supply'].includes(record.decision) || record.target !== 'production'
      || Date.parse(record.at) < Date.parse(installedAt) || !record.slot) continue;
    const run = runs.find((r) => r.job === record.job && r.target === record.target && r.slot === record.slot);
    if (record.decision !== 'low-supply' && run && Date.parse(run.endedAt ?? run.startedAt) < Date.parse(installedAt)) continue;
    const incident = { target: record.target, job: record.job, slot: record.slot,
      stage: record.decision === 'low-supply' ? 'supply' : 'failure', code: record.decision === 'low-supply' ? 'low-supply' : 'technical-failure' };
    const key = incidentKey(incident);
    const receipt = remote.find((r) => incidentKey(r) === key && r.status === 'sent')
      ?? remote.find((r) => incidentKey(r) === key);
    if (receipt?.status === 'sent') {
      state.incidents[key] = { ...incident, at: receipt.at ?? now, status: 'sent' };
      pending.delete(key);
    } else if (record.decision === 'low-supply' || receipt?.status === 'unsent' || state.incidents[key]?.status === 'unsent') {
      // Explicit missing/rejected delivery is retryable. A generic alert-failed
      // from the legacy runner can also be a timeout, so it is not this proof.
      if (receipt?.status === 'unsent' && state.incidents[key]?.status === 'unknown') state.incidents[key].status = 'unsent';
      pending.set(key, incident);
    } else if (!state.incidents[key]) {
      state.incidents[key] = { ...incident, at: now, status: 'unknown' };
    }
  }
  // A later terminal success closes a pending failure; no recovered backlog send.
  for (const [key, incident] of new Map([...Object.values(state.incidents).map((r) => [incidentKey(r), r]), ...pending])) {
    if (incident.stage === 'terminal' && activeTerminals && !activeTerminals.includes(key)) {
      pending.delete(key);
      state.incidents[key] = { ...incident, at: state.incidents[key]?.at ?? now,
        status: incident.status === 'sent' ? 'sent' : 'closed', closedAt: now };
      continue;
    }
    if (incident.stage !== 'failure') continue;
    const failed = runs.find((r) => r.job === incident.job && r.target === incident.target && r.slot === incident.slot);
    if (failed && runs.some((r) => r.job === incident.job && r.target === incident.target && r.outcome === 'success'
      && Date.parse(r.endedAt ?? r.startedAt) > Date.parse(failed.startedAt))) {
      pending.delete(key);
      state.incidents[key] = { ...incident, at: state.incidents[key]?.at ?? now,
        status: incident.status === 'sent' ? 'sent' : 'closed', closedAt: now };
    }
  }
  writeState(stateFile, state);
  const results = [];
  for (const incident of pending.values()) results.push(await deliver({ incident, stateFile, webhook, now, receipts: remote }));
  const current = readState(stateFile);
  publishNotificationReceipts(stateDir,current);
  const remaining = Object.values(current.incidents).filter((r) => ['unsent', 'sending', 'unknown'].includes(r.status) && !r.closedAt);
  return { results, ok: remaining.length === 0 };
}

/** Full assessed sweep; delivery failure never resets action/retry budgets. */
export async function runSweep({ apply = false, stateDir, deps, webhook, deliver, receipts = [] }) {
  const now = deps.now();
  const diagnostics = { malformedCount: 0, badLines: 0, skippedFiles: 0, readErrors: 0 };
  const read = (fn, fallback) => {
    try { return fn(); } catch { diagnostics.readErrors++; return fallback; }
  };
  const runs = read(() => deps.runs(), []), history = deps.history();
  const enabled = read(() => deps.enabledJobs(), []), held = read(() => deps.held(), true), busy = read(() => deps.busy(), true);
  for (const source of [runs.diagnostics, deps.diagnostics?.()]) {
    for (const key of Object.keys(diagnostics)) diagnostics[key] += source?.[key] ?? 0;
  }
  // Health evidence must not veto the pre-existing bounded recovery policy.
  // History reads remain strict: losing them could reset a recovery budget.
  const result = runPass({ apply, logFile: path.join(stateDir, 'actions.jsonl'),
    deps: { ...deps, now: () => now, runs: () => runs, history: () => history, enabledJobs: () => enabled, held: () => held, busy: () => busy } });
  if (!apply) return { ...result, observation: diagnostics };
  let health = null;
  const file = path.join(stateDir, 'health.json');
  const state = readState(file);
  if (state.installedAt) {
    health = evaluateHealth({ now, state, runs, snapshot: { version: 1, observedAt: now, held,
      jobs: TIMER_JOBS.map((job) => ({ job, period: job === 'news' ? 'daily' : 'weekly',
        mode: job === 'october-blog-backfill' ? 'backfill' : enabled.includes(job) ? 'enabled' : 'disabled' })),
      stages: [], fixer: { lastUsefulAt: now }, incidents: [] } });
    // This VM observer owns job terminals; digest stages are observed on the Mac.
    health.incidents = health.incidents.filter((r) => r.stage === 'terminal');
    health.state.monitors = Object.fromEntries(Object.entries(health.state.monitors).filter(([name]) => name.endsWith('/terminal')));
  }
  // Include semantic failures (missing/future terminal fields) in the receipt,
  // even for injected runs without readRuns' file/line diagnostics.
  if (health && !health.observerOk && diagnostics.malformedCount === 0) diagnostics.malformedCount++;
  const healthOk = Boolean(health?.observerOk) && diagnostics.malformedCount === 0 && diagnostics.readErrors === 0;
  const usefulFile = path.join(stateDir, 'last-useful-sweep.json');
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(usefulFile, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (healthOk) writeState(file, health.state);
  writeState(usefulFile, { version: 1, lastUsefulAt: healthOk ? now : previous.lastUsefulAt ?? null,
    checkedAt: now, status: healthOk ? 'success' : 'failure',
    ...(!healthOk ? { code: diagnostics.malformedCount ? 'receipt-malformed' : 'observer-unavailable' } : {}),
    mode: held ? 'hold' : busy ? 'busy' : 'active', ...diagnostics });
  const notifications = await notifyFixer({ stateDir, now, runs, history, records: result.records, incidents: healthOk ? health.incidents : [], receipts,
    installedAt: state.installedAt ?? now, activeTerminals: healthOk ? health.incidents.map(incidentKey) : null, webhook, deliver });
  return { ...result, notifications, healthOk, observation: diagnostics, health: health?.labels.filter((r) => r.stage === 'terminal') ?? [] };
}

async function main(argv = process.argv.slice(2)) {
  const opts = { apply: false, baseline: false, logRoot: LOG_ROOT, stateDir: STATE_DIR };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') opts.apply = true;
    else if (argv[i] === '--baseline') opts.baseline = true;
    else if (argv[i] === '--log-root') opts.logRoot = argv[++i];
    else if (argv[i] === '--state-dir') opts.stateDir = argv[++i];
    else throw new Error(`unsupported option ${argv[i]}`);
  }
  if (opts.baseline) {
    if (opts.apply) throw new Error('baseline and apply are separate actions');
    initializeFixer(opts.stateDir);
    console.log('fixer installation baseline retained');
    return;
  }
  const logFile = path.join(opts.stateDir, 'actions.jsonl');
  if (opts.apply) fs.mkdirSync(opts.stateDir, { recursive: true, mode: 0o750 });
  const diagnostics = {};
  const result = await runSweep({
    apply: opts.apply, stateDir: opts.stateDir,
    deps: {
      now: () => new Date().toISOString(),
      runs: () => readRuns(opts.logRoot, new Date().toISOString()),
      history: () => readHistory(logFile),
      enabledJobs: () => enabledJobs(TIMER_JOBS, spawnSync, false, diagnostics),
      held: () => fs.existsSync(HOLD),
      busy: () => runnerBusy(spawnSync, false, diagnostics),
      diagnostics: () => diagnostics,
      start: (unit) => systemctl(['start', '--no-block', unit]),
    },
  });
  console.log(JSON.stringify({ dryRun: result.dryRun, skipped: result.skipped ?? null, records: result.records,
    observation: result.observation,
    ...(result.notifications ? { notifications: result.notifications.results, health: result.health, healthOk: result.healthOk } : {}) }, null, 1));
  if (result.healthOk === false || (result.notifications && !result.notifications.ok)) process.exitCode = 1;
}

// realpath: a symlinked install path (e.g. macOS /var -> /private/var) must still run main.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try { await main(); } catch (error) { console.error(`ops fixer failed: ${error.message}`); process.exitCode = 1; }
}
