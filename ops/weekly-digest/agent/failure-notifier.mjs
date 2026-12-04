#!/usr/bin/env node
// Narrow OnFailure entrypoint. Never starts jobs or loads model/publisher auth.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliverIncident } from '../lib/incidents.mjs';
import { isoWeekKey, stageReceipt } from '../lib/stage-receipts.mjs';

export { isoWeekKey as editionAt } from '../lib/stage-receipts.mjs';

export async function notifyFailure(stage, {
  now = new Date().toISOString(), stateDir = '/var/lib/lv-digest-notifier',
  webhook = process.env.SLACK_WEBHOOK_URL, deliver = deliverIncident,
} = {}) {
  if (!['agent', 'publisher'].includes(stage)) throw new Error('unsupported digest failure stage');
  const incident = { target: 'production', job: `digest-${stage}`, slot: isoWeekKey(now), stage, code: `${stage}-failed` };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // Covers ExecStart/credential/pre-exec failures where the service code never ran.
  stageReceipt(path.join(stateDir, 'receipts.jsonl'), { stage, status: 'failure', code: incident.code, slot: incident.slot, now });
  return deliver({ incident, stateFile: path.join(stateDir, 'incidents.json'), webhook, now });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const args = process.argv.slice(3);
    if (args.length && (args.length !== 2 || args[0] !== '--state-dir' || !args[1])) throw new Error('unsupported notifier option');
    const result = await notifyFailure(process.argv[2], args.length ? { stateDir: args[1] } : {});
    console.log(JSON.stringify({ stage: process.argv[2], status: result.status }));
    if (!['sent', 'already-sent'].includes(result.status)) process.exitCode = 1;
  } catch {
    console.error('digest failure notifier failed');
    process.exitCode = 1;
  }
}
