import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sendHermes } from '../../ops/weekly-digest/lib/mac-delivery.mjs';

const summary = '  Weekly digest — café 😀\ncol1\tcol2\n\n';
const hermesSendSource = path.join(os.homedir(), '.hermes/hermes-agent/hermes_cli/send_cmd.py');

async function slackCall() {
  const calls = [];
  await sendHermes(summary, (command,args,options,callback)=>{
    const call={command,args,options:{...options}};calls.push(call);
    return {stdin:{on:()=>{},end:(body)=>{call.options.input=body;callback(null,'{"success":true,"message_id":"fixture-message"}');}}};
  });
  assert.equal(calls.length, 1);
  return calls[0];
}

test('async Hermes fallback selects Ofia and leaves the positional body unset for stdin', async () => {
  assert.deepEqual(await slackCall(), {
    command: path.join(os.homedir(), '.local/bin/hermes'),
    args: ['--profile', 'ofia', 'send', '-t', 'slack:C0B6HEAHZT4', '--json'],
    options: { input: summary, encoding: 'utf8', timeout: 180_000, maxBuffer: 256 * 1024 },
  });
});

test('installed Hermes parser reads the digest stdin byte-for-byte without sending', {
  skip: !fs.existsSync(hermesSendSource) && 'installed Hermes send_cmd.py unavailable; exact argv regression still runs',
}, async () => {
  const call = await slackCall();
  // Import only the send module (stdlib dependencies), register its real parser,
  // and read the body. Never call cmd_send or the parsed dispatcher function.
  const probe = spawnSync('python3', ['-I', '-B', '-c', `
import argparse, importlib.util, sys
spec = importlib.util.spec_from_file_location('offline_hermes_send', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
parser = argparse.ArgumentParser()
module.register_send_subparser(parser.add_subparsers(dest='command', required=True))
args = parser.parse_args(sys.argv[2:])
assert args.message is None, 'positional body overrides piped digest stdin'
assert not sys.stdin.isatty(), 'probe requires piped stdin'
body = module._read_message_body(args.message, args.file)
sys.stdout.buffer.write(body.encode('utf-8'))
`, hermesSendSource, ...call.args.slice(2)], { input: call.options.input, timeout: 10_000 });
  assert.equal(probe.status, 0, probe.stderr?.toString());
  assert.deepEqual(probe.stdout, Buffer.from(summary, 'utf8'));
});
