import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { deliverIncident, incidentKey, MAX_DELIVERY_LOCK_MS, writeState, readState } from '../../ops/weekly-digest/lib/incidents.mjs';
import { fetchVmHealthSnapshot } from '../../ops/weekly-digest/lib/fetchers.mjs';
import { baseline, evaluateHealth } from '../../ops/weekly-digest/lib/health.mjs';

const fixture = () => {
  const root = path.resolve('.pi/scratch/s2-alerts/review-tests');
  fs.mkdirSync(root, {recursive:true});
  return fs.mkdtempSync(path.join(root, 'case-'));
};
const source = (file) => fs.readFileSync(new URL(`../../${file}`,import.meta.url),'utf8');
const incident = {target:'production',job:'news',slot:'slot',stage:'terminal',code:'terminal-overdue'};
async function receiver(t) {
  const messages=[];
  const server=http.createServer(async(req,res)=>{
    let body=''; for await(const chunk of req) body+=chunk;
    messages.push(JSON.parse(body));res.end('ok');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  return {messages,webhook:`http://127.0.0.1:${server.address().port}`};
}
test('parsed product launchd jobs have valid calendar keys and run Node directly',()=>{
  for(const name of ['com.jonkthomas.lv-weekly-digest','com.jonkthomas.lv-daily-health']) {
    const file=new URL(`../../ops/weekly-digest/${name}.plist`,import.meta.url).pathname;
    const result=process.platform==='darwin'
      ? spawnSync('plutil',['-convert','json','-o','-',file],{encoding:'utf8'})
      : spawnSync('python3',['-c','import plistlib,json,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))',file],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const plist=JSON.parse(result.stdout);
    assert.deepEqual(plist.ProgramArguments,['__NODE__',`__INSTALL_DIR__/${name.endsWith('daily-health')?'run-health':'run-digest'}.mjs`]);
    assert.equal(plist.EnvironmentVariables.LC_ALL,'C');
    assert.ok(Object.keys(plist.StartCalendarInterval).every(k=>['Weekday','Hour','Minute'].includes(k)));
    if(name.endsWith('weekly-digest')) assert.deepEqual(plist.StartCalendarInterval,{Weekday:1,Hour:8,Minute:0});
    assert.doesNotMatch(source(`ops/weekly-digest/${name}.plist`),/memguard|\.pi\//i);
  }
  assert.doesNotMatch(source('ops/weekly-digest/install-mac.sh'),/memguard/i);
});
test('stale lock expires for other incidents; crashed sending identity remains unknown',async(t)=>{
  const root=fixture(),stateFile=path.join(root,'incidents.json'),lock=`${stateFile}.lock`;
  const old={...incident,slot:'crashed-slot'};
  writeState(stateFile,{version:1,incidents:{[incidentKey(old)]:{...old,status:'sending'}}});
  fs.mkdirSync(lock); // Legacy mkdir-only lease, left by a killed process.
  const stale=new Date(Date.now()-MAX_DELIVERY_LOCK_MS-1000);fs.utimesSync(lock,stale,stale);
  const r=await receiver(t);
  assert.equal((await deliverIncident({incident,stateFile,webhook:r.webhook})).status,'sent');
  assert.equal((await deliverIncident({incident:old,stateFile,webhook:r.webhook})).status,'unknown');
  assert.equal(r.messages.length,1);assert.equal(fs.existsSync(lock),false);
  assert.equal(readState(stateFile).incidents[incidentKey(old)].status,'sending');
});
test('fresh live owner blocks concurrent delivery; expired live pid and dead pid leases release',async(t)=>{
  const root=fixture(),stateFile=path.join(root,'incidents.json'),lock=`${stateFile}.lock`;
  fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:process.pid,token:'live'}));
  const r=await receiver(t);
  assert.equal((await deliverIncident({incident,stateFile,webhook:r.webhook})).code,'delivery-in-progress');
  assert.equal(r.messages.length,0);
  const stale=new Date(Date.now()-MAX_DELIVERY_LOCK_MS-1000);fs.utimesSync(lock,stale,stale);
  assert.equal((await deliverIncident({incident,stateFile,webhook:r.webhook})).status,'sent');
  const child=spawnSync(process.execPath,['-e',''],{encoding:'utf8'});assert.equal(child.status,0);
  fs.mkdirSync(lock);fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:child.pid,token:'dead'}));
  assert.equal((await deliverIncident({incident:{...incident,slot:'next'},stateFile,webhook:r.webhook})).status,'sent');
  assert.equal(r.messages.length,2);
});
test('a resumed expired owner preserves other incidents sent or marked unknown by its reclaimer',async(t)=>{
  const root=fixture(),stateFile=path.join(root,'incidents.json'),lock=`${stateFile}.lock`;
  const r=await receiver(t),first={...incident,slot:'sleeping-owner'},second={...incident,slot:'reclaimer'},uncertain={...incident,slot:'uncertain'};
  let resume,entered;
  const paused=new Promise(resolve=>{resume=resolve;});
  const started=new Promise(resolve=>{entered=resolve;});
  const sleeping=deliverIncident({incident:first,stateFile,webhook:r.webhook,send:async(...args)=>{
    entered();await paused;return fetch(...args);
  }});
  try {
    await started;
    const stale=new Date(Date.now()-MAX_DELIVERY_LOCK_MS-1000);fs.utimesSync(lock,stale,stale);
    assert.equal((await deliverIncident({incident:second,stateFile,webhook:r.webhook})).status,'sent');
    assert.equal((await deliverIncident({incident:uncertain,stateFile,webhook:r.webhook,send:async()=>({ok:false,status:503})})).status,'unknown');
  } finally {resume();await sleeping;}
  const journal=readState(stateFile);
  assert.equal(journal.incidents[incidentKey(first)]?.status,'sent');
  assert.equal(journal.incidents[incidentKey(second)]?.status,'sent');
  assert.equal(journal.incidents[incidentKey(uncertain)]?.status,'unknown');
  assert.equal((await deliverIncident({incident:second,stateFile,webhook:r.webhook})).status,'already-sent');
  assert.equal((await deliverIncident({incident:uncertain,stateFile,webhook:r.webhook})).status,'unknown');
  assert.equal(r.messages.length,2);
});
test('real VM read script keeps job coverage when the fixer receipt is missing',async()=>{
  const snapshot=await fetchVmHealthSnapshot(async command=>{
    const script=command.match(/^python3 - <<'PY'\n([\s\S]*)\nPY$/)?.[1];assert.ok(script);
    // Execute the real adapter script with only its OS reads replaced. No SSH,
    // systemctl, account files or VM state are touched by this local probe.
    const prelude=`import builtins,os,subprocess,types\ndef missing(*a,**k): raise FileNotFoundError()\nbuiltins.open=missing\nos.path.exists=lambda file: False\nsubprocess.run=lambda *a,**k: types.SimpleNamespace(stdout='enabled',returncode=0)\n`;
    const result=spawnSync('python3',['-I','-c',prelude+script],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);return result.stdout;
  });
  assert.deepEqual(snapshot.fixer,{});assert.ok(snapshot.jobs.length>0);
  const now=snapshot.observedAt,state=baseline(new Date(Date.parse(now)-27*3600_000).toISOString());
  const result=evaluateHealth({now,state,snapshot,runs:[]});
  assert.equal(result.observerOk,true);
  assert.ok(result.incidents.some(i=>i.job==='ops-fixer'&&i.code==='receipt-missing'));
  assert.ok(result.incidents.some(i=>i.job==='news'&&i.code==='terminal-overdue'));
});
test('digest dry-run command uses a fresh scratch default and preserves served artifacts',()=>{
  const root=fixture(),home=path.join(root,'home'),served=path.join(home,'.pi/agent/spec-decks/lv-digest');
  fs.mkdirSync(served,{recursive:true});
  const id='2026-12-02',name=`lv-digest-${id}`;
  for(const suffix of ['html','json']) fs.writeFileSync(path.join(served,`${name}.${suffix}`),'published-sentinel');
  const preload=path.join(root,'offline.mjs');
  fs.writeFileSync(preload,`import os from 'node:os';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';\nos.homedir=()=>${JSON.stringify(home)};os.tmpdir=()=>${JSON.stringify(root)};\ncp.execFileSync=()=> '[]';syncBuiltinESMExports();\ndelete process.env.EXEDEV_API_KEY;delete process.env.TREG_TOKEN;globalThis.fetch=async()=>({ok:true,text:async()=>'<urlset></urlset>'});`);
  const run=spawnSync(process.execPath,['--import',preload,'ops/weekly-digest/run-digest.mjs','--dry-run','--date','2026-12-02T12:00:00Z'],{encoding:'utf8',timeout:10000});
  assert.equal(run.status,0,run.stderr);
  const generated=fs.readdirSync(root).filter(file=>file.startsWith('lv-digest-dry-run-'));
  assert.equal(generated.length,1);
  assert.match(fs.readFileSync(path.join(root,generated[0],`${name}.html`),'utf8'),/ISO week/);
  for(const suffix of ['html','json']) assert.equal(fs.readFileSync(path.join(served,`${name}.${suffix}`),'utf8'),'published-sentinel');
  assert.equal(fs.existsSync(path.join(served,'index.html')),false);
});
test('fixer installer proves syntax and dry-run before changing code/units; missing runtime env is optional',()=>{
  const installer=source('ops/ops-fixer/install-vm.sh');
  assert.ok(installer.indexOf('node "$SRC/ops-fixer/fixer.mjs" >/dev/null')<installer.indexOf('install -m 0644 "$SRC/$rel"'));
  assert.ok(installer.indexOf('node "$SRC/ops-fixer/fixer.mjs" >/dev/null')<installer.indexOf('/etc/systemd/system/'));
  assert.match(source('ops/ops-fixer/systemd/lv-ops-fixer.service'),/^EnvironmentFile=-\/etc\/lv-ops-fixer-notifier.env$/m);
});
