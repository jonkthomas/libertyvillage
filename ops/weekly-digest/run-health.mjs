#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRun } from './lib/digest.mjs';
import { fetchVmLogs, fetchVmHealthSnapshot } from './lib/fetchers.mjs';
import { baseline, evaluateHealth } from './lib/health.mjs';
import { deliverIncident, incidentKey, readState, writeState } from './lib/incidents.mjs';
import { loadMacRoute, sendHermes, readMacStages } from './lib/mac-delivery.mjs';

export async function runHealth({ now, stateDir, snapshot, runs, error, route, stages = [] }) {
  const stateFile = path.join(stateDir, 'health.json');
  const state = readState(stateFile, baseline(now));
  if (!fs.existsSync(stateFile)) throw new Error('health baseline missing; accept installation with --baseline');
  if (snapshot) snapshot = { ...snapshot, stages: [...(snapshot.stages ?? []), ...stages] };
  const result = evaluateHealth({ now, state, snapshot, runs, error });
  if (!route.LV_MAC_SLACK_WEBHOOK_URL && route.LV_MAC_HERMES_FALLBACK !== '1') {
    result.incidents.push({ target: 'production', job: 'mac-observer', slot: 'configuration', stage: 'delivery', code: 'delivery-failed' });
  }
  writeState(stateFile, result.state);
  const journalFile = path.join(stateDir, 'incidents.json');
  const journal = readState(journalFile);
  const active = new Set(result.incidents.map(incidentKey));
  for (const [key, receipt] of Object.entries(journal.incidents)) {
    if (!active.has(key) && !receipt.closedAt) receipt.closedAt = now;
  }
  writeState(journalFile, journal);
  const deliveries = [];
  for (const incident of result.incidents) {
    const receipt = await deliverIncident({ incident, now, stateFile: journalFile, webhook: route.LV_MAC_SLACK_WEBHOOK_URL,
      hermes: route.LV_MAC_HERMES_FALLBACK === '1' ? sendHermes : undefined, receipts: snapshot?.incidents ?? [] });
    deliveries.push({ job: incident.job, stage: incident.stage, status: receipt.status });
  }
  return { labels: result.labels, deliveries, observerOk: result.observerOk, exitCode: result.observerOk && deliveries.every(r => ['sent', 'already-sent'].includes(r.status)) ? 0 : 1 };
}
async function main(args) {
  const opt = (key, fallback) => { const i = args.indexOf(key); return i >= 0 ? args[i+1] : fallback; };
  const now = new Date(opt('--date', new Date().toISOString())).toISOString();
  const install = path.join(os.homedir(), '.local/share/lv-weekly-digest');
  const stateDir = opt('--state-dir', path.join(install, 'health-state'));
  if (args.includes('--baseline')) {
    const file = path.join(stateDir, 'health.json');
    if (!fs.existsSync(file)) writeState(file, baseline(now));
    console.log('health installation baseline retained');
    return 0;
  }
  let route = {};
  try { route = loadMacRoute(opt('--route-env', path.join(install, 'mac-notifier.env'))); }
  catch { /* missing/invalid route is durably recorded by runHealth */ }
  // Only the existing VM transport key is loaded here, never runner credentials.
  try {
    const match = fs.readFileSync(path.join(install, 'digest.env'), 'utf8').match(/^EXEDEV_API_KEY=(.*)$/m);
    if (match && !process.env.EXEDEV_API_KEY) process.env.EXEDEV_API_KEY = match[1];
  } catch { /* fetcher produces an observer incident */ }
  let snapshot, runs = [], error = null;
  try {
    if (opt('--snapshot')) {
      const fixture = JSON.parse(fs.readFileSync(opt('--snapshot'), 'utf8'));
      snapshot = fixture.snapshot; runs = fixture.runs ?? [];
    } else {
      snapshot = await fetchVmHealthSnapshot();
      const files = await fetchVmLogs(new Date(Date.parse(now) - 10 * 86400_000).toISOString());
      runs = Object.entries(files).map(([name, body]) => parseRun(name, body)).filter(Boolean);
    }
  } catch { error = 'observer-unavailable'; }
  let stages = [];
  try { stages = readMacStages(path.join(install, 'stage-receipts.jsonl')); }
  catch { error = 'receipt-malformed'; }
  const result = await runHealth({ now, stateDir, snapshot, runs, error, route, stages });
  console.log(JSON.stringify(result));
  return result.exitCode;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => { console.error('health observer failed; inspect local configuration and receipts'); process.exitCode = 1; });
}
