// Pure clock-driven off-host observer. Starts never reset liveness.
import { incidentKey } from './incidents.mjs';
const HOUR = 3600_000;
const time = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
export function baseline(now) {
  if (!time(now)) throw new Error('invalid baseline time');
  return { version: 1, installedAt: now, incidents: {}, monitors: {} };
}
export function evaluateHealth({ now, state, snapshot, runs = [], error = null, target = 'production' }) {
  if (!time(now) || !time(state?.installedAt)) throw new Error('accepted installation baseline required');
  const next = structuredClone(state);
  const incidents = [], labels = [];
  const check = (job, stage, last, threshold, mode = 'enabled', explicitCode = null, slot = null) => {
    const name = `${target}/${job}/${stage}`;
    const previous = next.monitors[name] ?? {};
    const priorTime = previous.lastTerminalAt;
    const observed = time(last) && Date.parse(last) <= Date.parse(now) + 300_000 ? last : null;
    const lastTerminalAt = observed && (!time(priorTime) || Date.parse(observed) > Date.parse(priorTime)) ? observed : priorTime;
    const activeSince = previous.mode && previous.mode !== 'enabled' && mode === 'enabled' ? now : previous.activeSince ?? next.installedAt;
    const since = [lastTerminalAt, activeSince, next.installedAt].filter(time).sort((a,b) => Date.parse(b) - Date.parse(a))[0];
    const overdue = Date.parse(now) - Date.parse(since) > threshold;
    const due = mode === 'enabled' && (explicitCode || overdue);
    const monitor = { lastTerminalAt: lastTerminalAt ?? null, activeSince, mode, openSlot: due ? (explicitCode && slot ? slot : previous.openSlot ?? slot ?? `since:${since}`) : null };
    // A VM/Mac install can have different baselines before the first terminal.
    // Adopt the remote identity for the same still-open outage; unknown delivery
    // remains unknown across hosts, rather than becoming a second message.
    if (due && Array.isArray(snapshot?.incidents)) {
      const remote = snapshot.incidents.filter(r => {
        try { incidentKey(r); } catch { return false; }
        return r.target === target && r.job === job && r.stage === stage && !r.closedAt && time(r.at)
          && Date.parse(r.at) >= Date.parse(since) && (!explicitCode || !slot || r.slot === slot);
      }).sort((a,b) => Date.parse(b.at) - Date.parse(a.at))[0];
      if (remote) monitor.openSlot = remote.slot;
    }
    next.monitors[name] = monitor;
    labels.push({ job, stage, mode, status: mode !== 'enabled' ? mode : due ? 'incident' : 'healthy', lastTerminalAt: monitor.lastTerminalAt });
    if (due) {
      const incident = { target, job, slot: monitor.openSlot, stage, code: explicitCode || (job === 'ops-fixer' ? 'fixer-overdue' : 'terminal-overdue') };
      incidentKey(incident);
      incidents.push(incident);
    }
  };
  const valid = snapshot?.version === 1 && time(snapshot.observedAt) && Math.abs(Date.parse(now) - Date.parse(snapshot.observedAt)) < HOUR && typeof snapshot.held === 'boolean' && Array.isArray(snapshot.jobs) && snapshot.jobs.length > 0 && Array.isArray(snapshot.stages) && snapshot.fixer && Array.isArray(snapshot.incidents);
  const malformedStage = valid && snapshot.stages.some(r => !r || !time(r.at) || Date.parse(r.at) > Date.parse(now) + 300_000 || !['success', 'failure'].includes(r.status) || !['producer','delivery','ingest','agent','publisher'].includes(r.stage) || !r.job || !r.slot || !r.target);
  const malformedRuns = !Array.isArray(runs) || runs.some(r => !r || r.badLines > 0 || !r.job || !r.target || !time(r.startedAt) || (r.outcome !== 'incomplete' && (!time(r.endedAt) || Date.parse(r.endedAt) > Date.parse(now) + 300_000)));
  const malformedFixer = valid && time(snapshot.fixer.lastUsefulAt) && Date.parse(snapshot.fixer.lastUsefulAt) > Date.parse(now) + 300_000;
  if (error || !valid || malformedStage || malformedRuns || malformedFixer) {
    check('vm-observer', 'observer', null, 0, 'enabled', error && error !== 'receipt-malformed' ? 'observer-unavailable' : 'receipt-malformed');
    return { state: next, incidents, labels, observerOk: false };
  }
  check('vm-observer', 'observer', now, HOUR);
  for (const job of snapshot.jobs) {
    if (!/^[a-z][a-z-]+$/.test(job.job ?? '') || !['daily', 'weekly'].includes(job.period) || !['enabled', 'disabled', 'backfill', 'retired'].includes(job.mode)) {
      check('vm-observer', 'observer', null, 0, 'enabled', 'receipt-malformed');
      return { state: next, incidents, labels, observerOk: false };
    }
    const mode = job.mode === 'enabled' && snapshot.held ? 'hold' : job.mode;
    const terminals = runs.filter((r) => r.target === target && r.job === job.job && time(r.endedAt) && r.outcome !== 'incomplete');
    const last = terminals.sort((a,b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))[0]?.endedAt;
    check(job.job, 'terminal', last, job.period === 'daily' ? 26 * HOUR : 8 * 24 * HOUR, mode);
  }
  const fixer = snapshot.fixer;
  check('ops-fixer', 'sweep', fixer.lastUsefulAt, 26 * HOUR, 'enabled', fixer.status === 'failure' ? 'receipt-malformed' : !time(fixer.lastUsefulAt) ? 'receipt-missing' : null);
  for (const [job, stage] of [['digest-producer', 'producer'], ['digest-delivery', 'delivery'], ['digest-ingest', 'ingest'], ['digest-agent', 'agent'], ['digest-publisher', 'publisher']]) {
    const rows = snapshot.stages.filter((r) => r.target === target && r.job === job && r.stage === stage && time(r.at) && ['success', 'failure'].includes(r.status));
    const latest = rows.sort((a,b) => Date.parse(b.at) - Date.parse(a.at))[0];
    check(job, stage, latest?.at, 8 * 24 * HOUR, 'enabled', latest?.status === 'failure' && Date.parse(latest.at) >= Date.parse(state.installedAt) ? (stage === 'agent' ? 'agent-failed' : stage === 'publisher' ? 'publisher-failed' : 'delivery-failed') : null, latest?.slot);
  }
  // Runner/fixer receipts share the same identity; a sent remote receipt settles
  // a failed route locally without a second sender.
  for (const r of snapshot.incidents) {
    if (!['unsent', 'unknown', 'sent', 'sending'].includes(r?.status)) continue;
    try { incidentKey(r); } catch { continue; }
    if (r.target === target && r.status === 'unsent' && time(r.at) && Date.parse(r.at) >= Date.parse(state.installedAt)) incidents.push(r);
  }
  return { state: next, incidents: [...new Map(incidents.map(r => [incidentKey(r), r])).values()], labels, observerOk: true };
}
