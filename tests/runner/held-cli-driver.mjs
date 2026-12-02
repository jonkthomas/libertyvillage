// Test-only clock/reviewer adapter around the real CLI. Refuse every remote DB.
import '../content/fixtures/agent-sdk-mock.mjs';
import assert from 'node:assert/strict';
import { runCli, safeCliError } from '../../scripts/content/cli.mjs';
import { gateContent } from '../../scripts/content/gate.mjs';
import { FAST_SMOKE } from '../content/fixtures/content-db.mjs';
const url = new URL(process.env.CONTENT_DATABASE_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
assert.match(url.pathname, /^\/lv_test_/);
const runtime = { env: process.env, checkout: process.cwd(), deps: { smoke: FAST_SMOKE, clock: () => Date.parse(process.env.LV_TEST_NOW),
  onPhase: (phase) => { if (phase === process.env.LV_TEST_FAULT) throw new Error(`fault:${phase}`); } } };
runCli(process.argv.slice(2), { delegates: { heldRuntime: runtime, gateContent: (db, opts) => gateContent(db, opts, runtime) } })
  .then(({ result, exitCode }) => { console.log(JSON.stringify(result)); process.exitCode = exitCode; })
  .catch((error) => { console.log(JSON.stringify(safeCliError(error))); process.exitCode = ['ConflictError', 'ValidationError'].includes(error.code) ? 2 : 1; });
