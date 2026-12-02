import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { JOBS, main } from '../../ops/exedev-runner/runner.mjs';
const { publicationDate } = createRequire(import.meta.url)('../../scripts/weekly-blog-agent.js');
const ROOT = process.cwd();
const MON = new Date('2026-11-30T14:00:00.000Z');
const WED = '2026-12-02T11:00:00.000Z';
const SUN = '2026-12-06T11:00:00.000Z';

test('planned publication dates preserve the source clock and refuse wrong week/day/time', () => {
  assert.equal(publicationDate({}, MON).toISOString(), MON.toISOString());
  for (const date of [WED,SUN]) assert.equal(publicationDate({LV_PLANNED_PUBLICATION_AT:date}, MON).toISOString(),date);
  for (const date of ['2026-12-09T11:00:00.000Z','2026-12-04T11:00:00.000Z','2026-12-02T12:00:00.000Z','invalid'])
    assert.throws(()=>publicationDate({LV_PLANNED_PUBLICATION_AT:date},MON),/invalid planned publication date/);
  assert.equal(MON.toISOString(),'2026-11-30T14:00:00.000Z');
});

test('root helper validates trusted target/week/slot schedule before exposing only the planned date to generation', () => {
  const launcher = fs.readFileSync('ops/exedev-runner/launcher.sh','utf8');
  const helper = launcher.slice(launcher.indexOf('def held_publication_at('),launcher.indexOf('\nplanned_at ='));
  const code = `import datetime\n${helper}\nnow=datetime.datetime(2026,11,30,14,tzinfo=datetime.timezone.utc)\ns={'target':'staging','weekStart':'2026-11-30','slotNumber':1,'releaseAt':'${WED}'}\nassert held_publication_at(s,'weekly-blog',now,'staging')=='${WED}'\nfor change in [{'target':'test'},{'target':'production'},{'weekStart':'2026-12-07'},{'slotNumber':2},{'releaseAt':'${SUN}'},{'slotNumber':True}]:\n try:\n  held_publication_at(dict(s,**change),'weekly-blog',now,'staging')\n  raise AssertionError('invalid schedule accepted')\n except ValueError: pass\ntry:\n held_publication_at(s,'seo-improvements',now,'staging')\n raise AssertionError('wrong job accepted')\nexcept ValueError: pass\nprint('trusted schedule checks passed')\n`;
  assert.match(execFileSync('python3',['-c',code],{encoding:'utf8'}),/checks passed/);
  assert.match(launcher,/env\['LV_PLANNED_PUBLICATION_AT'\] = planned_at/);
});

test('installer renders the same unit actions it executes; preparation is Mon/Tue and disabled by default', () => {
  const output=execFileSync('bash',['ops/exedev-runner/install.sh','--plan'],{encoding:'utf8'});
  assert.match(output,/install .*lv-runner-weekly-blog-prepare\.timer \/etc\/systemd\/system/);
  assert.match(output,/systemctl disable --now lv-runner-weekly-blog-prepare\.timer/);
  assert.doesNotMatch(output,/systemctl enable/);
  assert.equal(JOBS['weekly-blog-prepare'].calendar,'Mon,Tue *-*-* 14:00:00 UTC');
  assert.match(fs.readFileSync('ops/exedev-runner/lv-runner-weekly-blog-prepare.timer','utf8'),/Unit=lv-runner@weekly-blog-prepare:production:scheduled.service/);
  for(const file of ['lv-runner-weekly-blog.timer','lv-runner-news.timer','lv-runner-seo-improvements.timer','lv-runner@.service']) {
    assert.equal(fs.readFileSync(`ops/exedev-runner/${file}`,'utf8'),execFileSync('git',['show',`5d0e627:ops/exedev-runner/${file}`],{encoding:'utf8'}));
  }
});

const env = { CONTENT_TARGET:'staging',CONTENT_DB_NAME:'lv_staging',CONTENT_DATABASE_URL:'postgres://localhost/lv_staging',CONTENT_DATABASE_URL_UNPOOLED:'postgres://localhost/lv_staging',
  CONTENT_SITE_URL:'https://staging.example.test',CONTENT_SITE_BYPASS:'fixture',CONTENT_DEPLOY_HOOK_URL:'https://hook.example.test',SLACK_WEBHOOK_URL:'https://slack.example.test' };
function dirs() { const root=fs.mkdtempSync(path.join(ROOT,'.pi/scratch/held/main-')); return {stateRoot:root,logRoot:root,env,held:()=>false,checkout:()=> 'fixture', now:()=>MON}; }

test('prepare job remains disabled without its separate activation flag', async () => {
  const prior=process.env.LV_HELD_PREPARE_ENABLED; delete process.env.LV_HELD_PREPARE_ENABLED;
  const deps=dirs();
  try {
    await main(['weekly-blog-prepare','staging','202611301400-scheduled'],deps);
    const log=fs.readFileSync(path.join(deps.logRoot,'weekly-blog-prepare-staging-202611301400-scheduled.jsonl'),'utf8');
    assert.match(log,/held-preparation-disabled/);
    assert.doesNotMatch(log,/cadence-schema-ready/);
  } finally { if(prior!==undefined) process.env.LV_HELD_PREPARE_ENABLED=prior; }
});

test('held preparation failure uses the existing weekly-blog alertFailure incident path and one receiver', async () => {
  const deps=dirs(), sends=[];
  await assert.rejects(main(['weekly-blog-prepare','staging','202611301400-scheduled'],{
    ...deps,runJob:()=>{throw Object.assign(new Error('held source changed'),{cliFailure:{reason:'cli-state',operation:'prepare',errorCode:'StateError',exit:1}});},
    fetch:async(url,init)=>{sends.push(JSON.parse(init.body));return {ok:true};},
  }),/runner failed/);
  assert.equal(sends.length,1);
  assert.match(sends[0].text,/job weekly-blog/);
  assert.match(sends[0].text,/Operation prepare/);
});
