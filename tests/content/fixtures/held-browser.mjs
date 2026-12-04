// Real Next reader UAT. Disposable app/export/build under storage-groom; durable
// screenshots and logs remain in the caller's per-run evidence directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from '@playwright/test';
import { exportContent } from '../../../scripts/content/export.mjs';

export async function heldReader(db, work, evidence) {
  if (!process.env.PI_STORAGE_ARTIFACT_DIR) throw new Error('held browser journey requires pi-storage-groom exec');
  const checkout = process.cwd();
  const root = path.join(process.env.PI_STORAGE_ARTIFACT_DIR, 'reader');
  fs.mkdirSync(root, { recursive: true });
  for (const dir of ['app', 'components', 'lib']) fs.cpSync(path.join(checkout, dir), path.join(root, dir), { recursive: true });
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'next.config.ts', 'postcss.config.mjs', 'next-env.d.ts']) fs.copyFileSync(path.join(checkout, file), path.join(root, file));
  fs.symlinkSync(path.join(checkout, 'node_modules'), path.join(root, 'node_modules'));
  fs.mkdirSync(path.join(root, 'scripts/content'), { recursive: true });
  for (const file of ['redirects.mjs', 'consolidation-clusters.json']) fs.copyFileSync(path.join(checkout, 'scripts/content', file), path.join(root, 'scripts/content', file));
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  for (const file of fs.readdirSync(path.join(checkout, 'public'))) if (file !== 'content-snapshot' && file !== 'media') fs.symlinkSync(path.join(checkout, 'public', file), path.join(root, 'public', file));
  await exportContent(db, { root, withAssets: true });
  const port = await new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
  const origin = `http://127.0.0.1:${port}`;
  const log = fs.openSync(path.join(evidence, 'next.log'), 'w');
  const server = spawn(path.join(os.homedir(), '.pi/agent/bin/memguard'), ['--', process.execPath, path.join(checkout, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: root, detached: true, stdio: ['ignore', log, log],
    env: { PATH: process.env.PATH, HOME: os.homedir(), LANG: 'C', LC_ALL: 'C', NEXT_TELEMETRY_DISABLED: '1' },
  });
  let browser;
  const report = { url: origin, checkout, app: root, auth: 'public-reader: N/A', cases: [] };
  const close = async () => {
    await browser?.close();
    const exited = once(server, 'exit').catch(() => {});
    try { process.kill(-server.pid, 'SIGTERM'); } catch { /* already exited */ }
    if (server.exitCode === null) await exited;
    fs.closeSync(log);
    fs.writeFileSync(path.join(evidence, 'browser.json'), JSON.stringify(report, null, 2));
  };
  try {
    let ready = false;
    for (let i = 0; i < 120 && server.exitCode === null; i++) {
      try { if ((await fetch(origin, { signal: AbortSignal.timeout(2000) })).ok) { ready = true; break; } } catch { /* starting */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(ready, true, 'Next webpack reader did not become ready');
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    browser = await chromium.launch({ headless: true,
      ...(process.env.PI_CHROMIUM_PATH ? { executablePath: process.env.PI_CHROMIUM_PATH }
        : !fs.existsSync(chromium.executablePath()) && fs.existsSync(systemChrome) ? { executablePath: systemChrome } : {}) });
    const page = await browser.newPage();
    assert.equal((await page.goto(`${origin}/blog/${work.slug}`)).status(), 404, 'held post must be absent in actual Next');
    report.cases.push('prepared post: HTTP 404');
    await page.close();
    return {
      close,
      async released() {
        await exportContent(db, { root, withAssets: true });
        for (const [device, viewport] of [['desktop', { width: 1440, height: 1000 }], ['phone', { width: 390, height: 844 }]]) {
          const context = await browser.newContext({ viewport });
          // Public app calls are irrelevant to this reader journey; block external
          // requests so UAT cannot emit analytics or contact providers.
          await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
          const page = await context.newPage();
          assert.equal((await page.goto(`${origin}/blog/${work.slug}`)).status(), 200);
          await page.getByRole('heading', { name: work.post.title, exact: true }).waitFor();
          assert.equal((await page.reload()).status(), 200);
          await page.getByRole('heading', { name: work.post.title, exact: true }).waitFor();
          const link = page.locator(`main a[href="/directory/${work.pack.sources[0].id}"]`).first();
          await link.click();
          await page.waitForURL(`**/directory/${work.pack.sources[0].id}`);
          // Directory h1 also includes its verified badge/accessibility text.
          await page.getByRole('heading', { level: 1 }).filter({ hasText: work.pack.sources[0].name }).waitFor();
          assert.equal((await page.reload()).status(), 200);
          await page.goto(`${origin}/blog/${work.slug}`);
          await page.screenshot({ path: path.join(evidence, `${device}.png`), fullPage: true });
          report.cases.push(`${device}: detail 200, reload 200, reference link -> directory heading, reload 200`);
          await context.close();
        }
        report.passed = true;
      },
    };
  } catch (error) { await close(); throw error; }
}
