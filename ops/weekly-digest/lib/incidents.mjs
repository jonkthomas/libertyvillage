// Shared incident identity and durable delivery receipts. Never persist a URL,
// response body or private diagnostic. An ambiguous send is never auto-retried.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// A primary request plus Hermes fallback fits in 195s. After 200s a crashed
// owner cannot indefinitely block unrelated incidents in the same journal.
export const MAX_DELIVERY_LOCK_MS = 200_000;
function acquireDeliveryLock(lock) {
  const token = randomUUID();
  const ownerFile = path.join(lock, 'owner.json');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
      return () => {
        try {
          if (JSON.parse(fs.readFileSync(ownerFile, 'utf8')).token !== token) return;
          fs.unlinkSync(ownerFile);
          fs.rmdirSync(lock);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stat, owner;
      try {
        stat = fs.lstatSync(lock);
        try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { /* legacy or torn lock: expire by age */ }
      } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      let dead = false;
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
        try { process.kill(owner.pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
      }
      if (!dead && Date.now() - stat.mtimeMs <= MAX_DELIVERY_LOCK_MS) return null;
      // Rename the abandoned directory before releasing it; a former owner's
      // finally block cannot remove a replacement lease with a different token.
      const expired = `${lock}.${token}.expired`;
      try {
        if (fs.lstatSync(lock).ino !== stat.ino) continue;
        fs.renameSync(lock, expired);
        try { fs.unlinkSync(path.join(expired, 'owner.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        fs.rmdirSync(expired);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return null;
}

export const SAFE_CODES = new Set(['terminal-overdue', 'fixer-overdue', 'observer-unavailable', 'receipt-malformed', 'receipt-missing', 'technical-failure', 'delivery-failed', 'agent-failed', 'publisher-failed', 'low-supply']);
const label = (v) => typeof v === 'string' && /^[A-Za-z0-9_.:+-]{1,160}$/.test(v);
export function incidentKey({ target, job, slot, stage }) {
  if (![target, job, slot, stage].every(label)) throw new Error('invalid incident identity');
  return JSON.stringify([target, job, slot, stage]);
}
export function readState(file, fallback = { version: 1, incidents: {} }) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state?.version !== 1 || !state.incidents || typeof state.incidents !== 'object' || Array.isArray(state.incidents)) throw new Error('invalid incident state');
    return state;
  } catch (error) { if (error.code === 'ENOENT') return structuredClone(fallback); throw error; }
}
export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}
export function incidentText(incident) {
  const code = SAFE_CODES.has(incident.code) ? incident.code : 'technical-failure';
  incidentKey(incident);
  return `Liberty Village: ${incident.target}/${incident.job}, ${incident.slot}, ${incident.stage}: ${code}. Owner: operator; inspect the private receipts and restore the failed stage. Ref: ${incidentKey(incident)}`;
}

/** Known rejection/pre-connect failure may fall back; ambiguous sends stay unknown. */
export async function deliverIncident({ incident, stateFile, webhook, hermes, now = new Date().toISOString(), receipts = [], send = fetch }) {
  const key = incidentKey(incident);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const lock = `${stateFile}.lock`;
  const release = acquireDeliveryLock(lock);
  if (!release) return { status: 'unknown', code: 'delivery-in-progress' };
  try {
    const state = readState(stateFile);
    const prior = state.incidents[key];
    if (receipts.some((r) => { try { return r.status === 'sent' && incidentKey(r) === key; } catch { return false; } }) || prior?.status === 'sent') {
      state.incidents[key] = { ...incident, code: SAFE_CODES.has(incident.code) ? incident.code : 'technical-failure', at: prior?.at ?? now, status: 'sent' };
      writeState(stateFile, state);
      return { status: 'already-sent', key };
    }
    if (receipts.some((r) => { try { return ['sending', 'unknown'].includes(r.status) && incidentKey(r) === key; } catch { return false; } })) {
      state.incidents[key] = { target: incident.target, job: incident.job, slot: incident.slot, stage: incident.stage, at: now, status: 'unknown', code: 'delivery-failed' };
      writeState(stateFile, state);
      return { status: 'unknown', key };
    }
    if (prior && ['sending', 'unknown'].includes(prior.status)) return { status: 'unknown', key };
    const record = { target: incident.target, job: incident.job, slot: incident.slot, stage: incident.stage, code: SAFE_CODES.has(incident.code) ? incident.code : 'technical-failure', at: now, status: 'unsent' };
    const persist = (status, route, messageId) => {
      const state = readState(stateFile);
      state.incidents[key] = { ...record, status, ...(route ? { route } : {}), ...(typeof messageId === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(messageId) ? { messageId } : {}) };
      writeState(stateFile, state);
      return { status, key, ...(state.incidents[key].messageId ? { messageId: state.incidents[key].messageId } : {}) };
    };
    const text = incidentText(record);
    let validRoute = false;
    if (webhook) {
      try { const u = new URL(webhook); validRoute = u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)); } catch { /* missing valid route */ }
    }
    if (validRoute) {
      persist('sending', 'webhook');
      try {
        const res = await send(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(15_000) });
        if (res.ok) return persist('sent', 'webhook');
        // A server-side failure can occur after accepting a message.
        if (res.status >= 500) return persist('unknown', 'webhook');
      } catch (error) {
        // These failures happen before connecting/sending. A generic timeout,
        // reset or socket failure may follow acceptance and must stay unknown.
        const code = error?.cause?.code ?? error?.code;
        if (!['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return persist('unknown', 'webhook');
      }
    }
    if (hermes) {
      persist('sending', 'hermes');
      try { const receipt = await hermes(text); if (receipt?.messageId) return persist('sent', 'hermes', receipt.messageId); }
      catch { return persist('unknown', 'hermes'); }
      return persist('unknown', 'hermes');
    }
    return persist('unsent');
  } finally { release(); }
}
