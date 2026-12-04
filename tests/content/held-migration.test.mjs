import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { testDb } from './helpers/db.mjs';
import { runCli } from '../../scripts/content/cli.mjs';

test('populated 0009 -> 0010 transaction rollback, CHECK replacement twice, defaults and old-state writes', async () => {
  const h = await testDb({ through: '0009' });
  const { db } = h;
  const sql = fs.readFileSync(new URL('../../scripts/content/migrations/0010_held_submissions.sql', import.meta.url), 'utf8');
  const states = ['open', 'gating', 'published', 'rejected', 'blocked', 'error', 'compensated'];
  const saved = { ...process.env };
  Object.assign(process.env, { CONTENT_DATABASE_URL: h.url, CONTENT_DATABASE_URL_UNPOOLED: h.url, CONTENT_DB_NAME: h.name, CONTENT_SITE_URL: 'http://127.0.0.1:1' });
  const insert = (state, prefix) => db.query(`insert into content.submissions(kind,target,actor,idempotency_key,request_sha256,state)
    values('manual','test','migration-fixture',$1,'fixture',$2)`, [`${prefix}:${state}`, state]);
  try {
    for (const state of states) await insert(state, 'before');
    const before = (await db.query('select * from content.submissions order by id')).rows;
    await assert.rejects(db.tx(async (c) => { await c.query(sql); throw new Error('migration-fault'); }), /migration-fault/);
    assert.equal((await db.query("select count(*)::int as n from information_schema.columns where table_schema='content' and table_name='submissions' and column_name='release_at'")).rows[0].n, 0);
    assert.deepEqual((await db.query('select * from content.submissions order by id')).rows, before);
    const first = await runCli(['migrate', '--target', 'test']);
    assert.deepEqual(first.result.applied, ['0010']);
    assert.deepEqual((await runCli(['migrate', '--target', 'test'])).result.applied, []);
    // The SQL itself also tolerates replay on a populated DB.
    await db.tx((c) => c.query(sql));
    await db.tx((c) => c.query(sql));
    for (const state of states) await insert(state, 'after');
    const after = (await db.query('select * from content.submissions order by id')).rows;
    assert.equal(after.length, states.length * 2);
    for (const [i, original] of before.entries()) {
      const { release_at, prepared_at, held_binding, prepared_identity, held_closure, held_release_receipt, ...unchanged } = after[i];
      assert.deepEqual(unchanged, original);
      assert.deepEqual([release_at, prepared_at, held_binding, prepared_identity, held_closure, held_release_receipt], [null, null, null, null, null, null]);
    }
    const constraint = (await db.query("select pg_get_constraintdef(oid) as def from pg_constraint where conname='submissions_state_check'")).rows[0].def;
    for (const state of [...states, 'preparing', 'prepared']) assert.ok(constraint.includes(`'${state}'`));
    await assert.rejects(insert('invented', 'invalid'), /submissions_state_check/);
    await assert.rejects(insert('preparing', 'unbound-held'), /submissions_held_check/);
  } finally {
    await h.close();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
