import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, alertFailure, runWeeklyBlog, runCadencePreflight, classifyCliFailure, newsTerminalResult, summarizeNewsDecision, inspectTopicSupply } from '../../ops/exedev-runner/runner.mjs';
import { createWorld } from '../runner/fake-cadence.mjs';
import { parseRun, buildModel } from '../../ops/weekly-digest/lib/digest.mjs';
import { notifyFixer } from '../../ops/ops-fixer/fixer.mjs';
import { deliverIncident } from '../../ops/weekly-digest/lib/incidents.mjs';
import { runnerAlertPlan, runnerAlertDetails } from '../../ops/weekly-digest/lib/runner-alert-contract.mjs';

const ROOT=fileURLToPath(new URL('../../',import.meta.url));
const NOW=new Date('2026-12-02T11:00:00Z');
const fixture=()=>{const root=path.join(ROOT,'.pi/scratch/s2-alerts/runner-integration');fs.mkdirSync(root,{recursive:true});return fs.mkdtempSync(path.join(root,'case-'));};
async function receiver(t) {
  const messages=[];
  const server=http.createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;messages.push(JSON.parse(body));res.end('ok');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  return {messages,webhook:`http://127.0.0.1:${server.address().port}`};
}
function options(root,webhook,runJob) {
  return {stateRoot:path.join(root,'state'),logRoot:path.join(root,'logs'),now:()=>NOW,held:()=>false,checkout:()=> 'a'.repeat(40),runJob,
    env:{CONTENT_TARGET:'staging',CONTENT_DB_NAME:'lv_staging',CONTENT_DATABASE_URL:'postgres://fixture@127.0.0.1/lv_staging',CONTENT_DATABASE_URL_UNPOOLED:'postgres://fixture@127.0.0.1/lv_staging',CONTENT_DEPLOY_HOOK_URL:'https://hook.invalid',CONTENT_SITE_URL:'https://staging.invalid',CONTENT_SITE_BYPASS:'fixture',SLACK_WEBHOOK_URL:webhook}};
}
function readRun(root,job,slot) {
  return parseRun(`${job}-staging-${slot}.jsonl`,fs.readFileSync(path.join(root,'logs',`${job}-staging-${slot}.jsonl`),'utf8'));
}
test('actual runner main retains 17 evidence-only news no-post terminals with zero Slack requests',async(t)=>{
  const r=await receiver(t),root=fixture(),runs=[];
  const deps=options(root,r.webhook,async(job,target,slot,request,log)=>{
    const published={published:0,status:'no_eligible_candidate',evaluations:[]};
    fs.appendFileSync(log,JSON.stringify({at:NOW.toISOString(),event:'news-decision',...summarizeNewsDecision(published)})+'\n');
    return newsTerminalResult(published);
  });
  for(let n=0;n<17;n++) {
    const slot=`20261202-news-${n}`;await main(['news','staging',slot],deps);
    const run=readRun(root,'news',slot);assert.equal(run.outcome,'success');assert.equal(run.terminalReceipt.status,'success');runs.push({...run,target:'production'});
  }
  assert.equal(r.messages.length,0);
  const model=buildModel({generatedAt:NOW.toISOString(),window:{from:'2026-12-01T00:00:00Z',to:'2026-12-03T00:00:00Z'},runs,posted:[],queue:{timers:[]},gsc:{weeks:[]}});
  assert.equal(model.newsNoPost,17);
});
test('preflight crash, real blog deficit/partial, gate rejection and no-throw deficit each send once through main',async(t)=>{
  const r=await receiver(t);
  const cases=[
    ['preflight',async()=>runCadencePreflight('staging',{wait:async()=>{},cliCall:()=>{
      throw Object.assign(new Error('PRIVATE-ERROR-MARKER'),{cliFailure:classifyCliFailure(process.execPath,['scripts/content/cli.mjs','cadence','preflight'],{status:1,elapsedMs:10001,stdout:JSON.stringify({error:'Error',message:'Connection terminated due to connection timeout'})})});
    }})],
    ['empty',async()=>{const world=createWorld({now:NOW,queue:[]});try{return runWeeklyBlog({target:'staging',slot:'20261202-empty',deps:world.deps});}finally{world.cleanup();}}],
    ['partial',async()=>{const world=createWorld({now:NOW});try{return runWeeklyBlog({target:'staging',slot:'20261202-partial',request:{topic:'Coffee Shops'},deps:world.deps});}finally{world.cleanup();}}],
    ['gate',async()=>{throw new Error('gate blocked or rejected');}],
    ['no-throw',async()=>({cadenceMet:false,contentCount:1})],
  ];
  for(const [name,runJob] of cases) {
    const root=fixture(),slot=`20261202-${name}`,deps=options(root,r.webhook,runJob),before=r.messages.length;
    for(let repeat=0;repeat<2;repeat++) {
      if(name==='no-throw')await main(['weekly-blog','staging',slot],deps);
      else await assert.rejects(main(['weekly-blog','staging',slot],deps),/runner failed/);
    }
    assert.equal(r.messages.length-before,1,name);
    const run=readRun(root,'weekly-blog',slot);assert.equal(run.incidentReceipts.at(-1).status,'sent');assert.ok(run.terminalReceipt);
    const reconciled=await deliverIncident({incident:run.incidentReceipts.at(-1),receipts:run.incidentReceipts,stateFile:path.join(root,'observer.json'),webhook:r.webhook});
    assert.equal(reconciled.status,'already-sent');assert.equal(r.messages.length-before,1);
    const text=r.messages.at(-1).text;
    assert.match(text,/Target staging; job weekly-blog; slot\/edition/);assert.match(text,/week 2026-W49/);assert.match(text,/Blog output (?:unknown|0|1)\/2; remaining (?:unknown|2|1)/);
    if(name==='preflight')assert.match(text,/Operation cadence-preflight; elapsed 10001ms; code PG_CONNECT_TIMEOUT/);
    if(name==='partial')assert.match(text,/Blog output 1\/2; remaining 1/);
    assert.doesNotMatch(text,/PRIVATE-ERROR-MARKER|Connection terminated|errorEnvelope|postgres:\/\//);
  }
});
test('already-met blog no-op stays quiet, technical news failures still alert, roundup holds use one edition',async(t)=>{
  const r=await receiver(t),root=fixture();
  await main(['weekly-blog','staging','20261202-met'],options(root,r.webhook,async()=>({cadenceMet:true,noChanges:true})));
  assert.equal(r.messages.length,0);
  const failed=options(root,r.webhook,async()=>newsTerminalResult({published:0,status:'no_eligible_candidate',error:'timeout_after_1000ms'}));
  await assert.rejects(main(['news','staging','20261202-technical'],failed),/runner failed/);assert.equal(r.messages.length,1);
  assert.match(r.messages[0].text,/news-model-failed/);
  assert.equal(runnerAlertPlan({target:'staging',job:'news',slot:'20261202-no-source',terminal:'failure',reason:'no healthy news source'}).cause,'news-source-failed');
  const held=options(root,r.webhook,async()=>({reason:'roundup-hold',week:'2026-11-30',census:{accepted:0}}));
  await main(['weekly-roundup','staging','20261202-hold-one'],held);
  await main(['weekly-roundup','staging','20261202-hold-two'],held);
  assert.equal(r.messages.length,2);assert.match(r.messages.at(-1).text,/slot\/edition 2026-11-30/);
});
test('existing alertFailure sender persists one slot incident and the fixer retries only an explicit unsent receipt',async(t)=>{
  const r=await receiver(t),root=fixture(),stateFile=path.join(root,'runner.json'),events=[];
  const args={webhook:r.webhook,stateFile,target:'production',job:'weekly-blog',slot:'20261202-direct',reason:'gate blocked or rejected',now:NOW,log:(event,detail)=>events.push({event,...detail})};
  assert.equal(await alertFailure(args),true);assert.equal(await alertFailure(args),true);assert.equal(r.messages.length,1);
  assert.equal(events.filter(row=>row.event==='incident-receipt').length,2);
  const sent=events.at(-1);
  const settled=await notifyFixer({stateDir:path.join(root,'fixer'),now:NOW.toISOString(),installedAt:'2026-12-01T00:00:00Z',receipts:[sent],webhook:r.webhook});
  assert.equal(settled.ok,true);assert.equal(r.messages.length,1);
  const missing={...args,webhook:null,slot:'20261202-no-route'};
  assert.equal(await alertFailure(missing),false);const unsent=events.at(-1);assert.equal(unsent.status,'unsent');
  const run={target:unsent.target,job:unsent.job,slot:unsent.slot,startedAt:unsent.at,endedAt:unsent.at,outcome:'failure',incidentReceipts:[unsent]};
  const options={stateDir:path.join(root,'retry-fixer'),now:NOW.toISOString(),installedAt:'2026-12-01T00:00:00Z',runs:[run],webhook:r.webhook};
  assert.equal((await notifyFixer(options)).ok,true);assert.equal((await notifyFixer(options)).ok,true);
  assert.equal(r.messages.length,2);
});
test('S1 real census wires stable LOW/UNAVAILABLE incidents once, then a recovered/new episode can notify',async(t)=>{
  const r=await receiver(t),root=fixture(),world=createWorld({now:NOW,queue:[]});t.after(()=>world.cleanup());
  const original=world.deps.exportSnapshot;
  const deps=options(root,r.webhook,async(job,target,slot,request,log,notifications)=>{
    world.deps.onTopicSupplyIncident=incident=>{notifications.topicSupplyIncident=incident;};
    inspectTopicSupply({target,deps:world.deps});return {noChanges:true};
  });
  await main(['topic-discovery','staging','20261202-supply-one'],deps);
  const stable=JSON.parse(fs.readFileSync(path.join(world.stateRoot,'topic-supply/staging/incident.json'))).id;
  world.deps.exportSnapshot=()=>{throw new Error('private queue failure');};
  await main(['topic-discovery','staging','20261202-supply-two'],deps);
  assert.equal(JSON.parse(fs.readFileSync(path.join(world.stateRoot,'topic-supply/staging/incident.json'))).id,stable);
  assert.equal(r.messages.length,1);assert.match(r.messages[0].text,/TOPIC_SUPPLY_LOW/);assert.doesNotMatch(r.messages[0].text,/private/);
  // A distinct target/episode which begins unavailable is also delivered once.
  const other=fixture();deps.stateRoot=path.join(other,'state');
  const file=path.join(world.stateRoot,'topic-supply/staging/incident.json');
  const prior=JSON.parse(fs.readFileSync(file));fs.writeFileSync(file,JSON.stringify({...prior,state:'recovered'}));
  await main(['topic-discovery','staging','20261202-unavailable-one'],deps);
  await main(['topic-discovery','staging','20261202-unavailable-two'],deps);
  assert.equal(r.messages.length,2);assert.match(r.messages[1].text,/TOPIC_SUPPLY_UNAVAILABLE/);
  world.deps.exportSnapshot=original;
});
test('pre-checkout standalone command loads installed alert helpers and persists a terminal failure',async(t)=>{
  const r=await receiver(t),root=fixture(),entry=path.join(root,'runner.mjs'),helpers=path.join(root,'lv-runner-alerts');fs.mkdirSync(helpers);
  fs.copyFileSync(path.join(ROOT,'ops/exedev-runner/runner.mjs'),entry);
  for(const name of ['runner-alert-contract','incidents','stage-receipts'])fs.copyFileSync(path.join(ROOT,`ops/weekly-digest/lib/${name}.mjs`),path.join(helpers,`${name}.mjs`));
  const env={PATH:process.env.PATH,LV_RUNNER_STATE_ROOT:path.join(root,'state'),LV_RUNNER_LOG_ROOT:path.join(root,'logs'),LV_RUNNER_REPO:path.join(root,'missing-repo'),SLACK_WEBHOOK_URL:r.webhook};
  for(let repeat=0;repeat<2;repeat++) {
    const code=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[entry,'weekly-blog','staging','20261202-command'],{env,stdio:['ignore','ignore','pipe']});child.on('error',reject);child.on('close',resolve);});
    assert.equal(code,1);
  }
  assert.equal(r.messages.length,1);const run=readRun(root,'weekly-blog','20261202-command');assert.equal(run.terminalReceipt.status,'failure');assert.equal(run.incidentReceipts.at(-1).status,'sent');
});
test('corrupt and unwritable runner journals fall back once and log unknown persistence receipts',async(t)=>{
  const r=await receiver(t),root=fixture();
  const corrupt=path.join(root,'corrupt.json');fs.writeFileSync(corrupt,'invalid-json');
  const blocked=path.join(root,'not-a-directory');fs.writeFileSync(blocked,'fixture');
  for(const [index,stateFile] of [corrupt,path.join(blocked,'incidents.json')].entries()) {
    const rows=[];
    assert.equal(await alertFailure({webhook:r.webhook,stateFile,target:'production',job:'weekly-blog',slot:`20261202-persistence-${index}`,reason:'gate blocked or rejected',log:(event,details)=>rows.push({event,...details})}),true);
    assert.ok(rows.some(row=>row.event==='incident-persistence-failed'));
    assert.equal(rows.find(row=>row.event==='incident-receipt').status,'unknown');
  }
  assert.equal(r.messages.length,2);
});
test('post-send persistence failure never sends twice; a failed success-path notice never blocks main',async(t)=>{
  const r=await receiver(t),root=fixture(),stateFile=path.join(root,'incidents.json'),rows=[];
  const sent=await alertFailure({webhook:r.webhook,stateFile,target:'production',job:'weekly-blog',slot:'20261202-after-send',reason:'gate blocked or rejected',log:(event,details)=>rows.push({event,...details})},async(...args)=>{
    const response=await fetch(...args);fs.writeFileSync(stateFile,'corrupt-after-send');return response;
  });
  assert.equal(sent,true);assert.equal(r.messages.length,1);assert.ok(rows.some(row=>row.event==='incident-persistence-failed'));
  const deps=options(root,r.webhook,async()=>({cadenceMet:false,contentCount:1}));
  fs.mkdirSync(deps.stateRoot);fs.writeFileSync(path.join(deps.stateRoot,'incidents.json'),'broken');
  deps.fetch=async()=>{throw new Error('unavailable receiver');};
  await main(['weekly-blog','staging','20261202-unavailable-notice'],deps);
  const events=fs.readFileSync(path.join(deps.logRoot,'weekly-blog-staging-20261202-unavailable-notice.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(events.some(row=>row.event==='success'));assert.ok(events.some(row=>row.event==='terminal-receipt'&&row.status==='success'));
  assert.ok(events.some(row=>row.event==='incident-persistence-failed'));
});
test('fixer-delivered unsent supply receipt is re-read before the runner observes the episode again',async(t)=>{
  const r=await receiver(t),root=fixture(),fixer=path.join(root,'fixer'),rows=[];
  const args={webhook:null,stateFile:path.join(root,'runner.json'),receiptStateFile:path.join(fixer,'notification-receipts.json'),target:'production',job:'topic-discovery',slot:'20261202-supply-retry',now:NOW,
    topicSupplyIncident:{id:'topic-supply:production:fixed',target:'production',state:'open',code:'TOPIC_SUPPLY_LOW',normal:7,rejected:{}},log:(event,details)=>rows.push({event,...details})};
  assert.equal(await alertFailure(args),false);
  const receipt=rows.find(row=>row.event==='incident-receipt');
  const parsed=parseRun('topic-discovery-production-20261202-supply-retry.jsonl',[
    {event:'start',at:NOW.toISOString(),target:'production',job:'topic-discovery',slot:'20261202-supply-retry'},receipt,
    {event:'success',at:NOW.toISOString()},
  ].map(JSON.stringify).join('\n'));
  assert.equal(parsed.incidentReceipts[0].code,'low-supply');
  assert.equal((await notifyFixer({stateDir:fixer,now:NOW.toISOString(),installedAt:'2026-12-01T00:00:00Z',runs:[parsed],webhook:r.webhook})).ok,true);
  assert.equal(r.messages.length,1);assert.match(r.messages[0].text,/supply: low-supply/);
  const file=path.join(fixer,'notification-receipts.json');assert.equal(fs.statSync(file).mode&0o777,0o640);
  assert.equal(fs.statSync(file).gid,fs.statSync(fixer).gid);
  for(let repeat=0;repeat<2;repeat++)assert.equal(await alertFailure({...args,webhook:r.webhook}),true);
  assert.equal(r.messages.length,1);
});
test('unknown operation/errorCode are allowlisted in both the plan and final renderer',async(t)=>{
  const r=await receiver(t),root=fixture();
  const cliFailure={operation:'PRIVATE_OPERATION_MARKER',errorCode:'PRIVATE_ERROR_MARKER',elapsedMs:99,errorEnvelope:{message:'PRIVATE_ENVELOPE_MARKER'}};
  const plan=runnerAlertPlan({target:'production',job:'weekly-blog',slot:'20261202-allowlist',terminal:'failure',cliFailure});
  assert.equal(plan.operation,'unknown');assert.equal(plan.errorCode,'unknown');
  const forged=runnerAlertDetails({...plan,...cliFailure});assert.match(forged,/Operation unknown; elapsed 99ms; code unknown/);assert.doesNotMatch(forged,/PRIVATE_/);
  assert.equal(await alertFailure({webhook:r.webhook,stateFile:path.join(root,'incidents.json'),target:'production',job:'weekly-blog',slot:'20261202-allowlist',cliFailure}),true);
  assert.match(r.messages[0].text,/Operation unknown; elapsed 99ms; code unknown/);assert.doesNotMatch(r.messages[0].text,/PRIVATE_/);
  const known=runnerAlertPlan({target:'production',job:'weekly-blog',slot:'20261202-known',terminal:'failure',cliFailure:{operation:'cadence-preflight',errorCode:'PG_CONNECT_TIMEOUT',elapsedMs:10001}});
  assert.equal(known.operation,'cadence-preflight');assert.equal(known.errorCode,'PG_CONNECT_TIMEOUT');
});
