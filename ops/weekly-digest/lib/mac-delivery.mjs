import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { deliverIncident, readState, writeState } from './incidents.mjs';

export function loadMacRoute(file) {
  const env = {};
  try {
    if ((fs.statSync(file).mode & 0o077) !== 0) throw new Error('Mac route file must be mode 0600');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^(LV_MAC_SLACK_WEBHOOK_URL|LV_MAC_HERMES_FALLBACK)=(.*)$/);
      if (match) env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    if (env.LV_MAC_SLACK_WEBHOOK_URL) {
      const url = new URL(env.LV_MAC_SLACK_WEBHOOK_URL);
      if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)))) throw new Error('invalid Mac delivery route');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return env;
}
// Async child stdin prevents the message or a webhook from entering argv.
export function sendHermes(text, run = execFile) {
  return new Promise((resolve, reject) => {
    const child = run(path.join(os.homedir(), '.local/bin/hermes'), ['--profile', 'ofia', 'send', '-t', 'slack:C0B6HEAHZT4', '--json'], { timeout: 180_000, maxBuffer: 256 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) return reject(new Error('Hermes delivery unknown'));
      try {
        const parsed = JSON.parse(stdout);
        resolve({ messageId: parsed.success === true ? parsed.message_id : undefined });
      } catch { reject(new Error('Hermes receipt malformed')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}
/** Full digest primary route, keyed by edition, using the shared send ledger. */
export async function deliverDigest({ text, incident, stateFile, route, now, send = fetch, hermes = sendHermes }) {
  // Reuse durable send semantics without persisting the private full digest.
  return deliverIncident({ incident, stateFile, now, webhook: route.LV_MAC_SLACK_WEBHOOK_URL,
    hermes: route.LV_MAC_HERMES_FALLBACK === '1' ? () => hermes(text) : undefined,
    send: (url, options) => send(url, { ...options, body: JSON.stringify({ text }) }) });
}
export function appendMacStage(file, receipt) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify({ version: 1, ...receipt }) + '\n', { mode: 0o600 });
}
export function readMacStages(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
export { readState, writeState };
