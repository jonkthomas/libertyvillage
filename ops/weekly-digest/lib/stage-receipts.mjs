import fs from 'node:fs';
import path from 'node:path';

export function isoWeekKey(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw new Error('invalid receipt date');
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 3 - (d.getUTCDay() + 6) % 7);
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const firstThursday = Date.UTC(year, 0, 4 + 3 - (jan4.getUTCDay() + 6) % 7);
  return `${year}-W${String(1 + Math.round((d.getTime() - firstThursday) / 604800000)).padStart(2, '0')}`;
}

export function assertFreshDigest(digest, now = new Date()) {
  const current = new Date(now).getTime(), produced = Date.parse(digest?.generatedAt ?? '');
  if (!Number.isFinite(current) || !Number.isFinite(produced) || produced > current + 5 * 60_000
    || current - produced > 36 * 3600_000 || isoWeekKey(produced) !== isoWeekKey(current)) {
    throw new Error('missing, stale or wrong-week digest');
  }
}

export function stageReceipt(file, { stage, status, code, slot, now = new Date() }) {
  if (!['agent', 'publisher'].includes(stage) || !['success', 'failure'].includes(status)
    || !/^[a-z0-9-]{1,64}$/.test(code) || !/^\d{4}-W\d{2}$/.test(slot)) throw new Error('invalid stage receipt');
  const receipt = { version: 1, target: 'production', job: `digest-${stage}`, slot, stage,
    at: new Date(now).toISOString(), status, code };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
  fs.appendFileSync(file, `${JSON.stringify(receipt)}\n`, { mode: 0o640 });
  return receipt;
}
