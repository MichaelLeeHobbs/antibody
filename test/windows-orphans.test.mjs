// The windows-orphans pack's after-call check, run against real processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import afterStop, * as pack from '../packs/windows-orphans/post.mjs';
import { call, onWindows, tempHome } from './helpers.mjs';

// A node server whose parent has exited, as TaskStop leaves one. It ends itself if the test can't.
const SERVER = "/*“dev”*/const ports=[];for(const host of['127.0.0.1','::1'])require('net').createServer().listen(0,host,function(){if(ports.push(this.address().port)===2)require('fs').writeFileSync(process.env.PORT_FILE,ports.join())});setTimeout(process.exit,60000)";
const PARENT = "const c=require('child_process').spawn(process.execPath,['-e',process.env.SERVER],{detached:true,stdio:'ignore',windowsHide:true});c.unref();process.stdout.write(String(c.pid))";

test('a left-over server is named with its IPv4 and IPv6 ports (#119), and curly quotes in its command line intact (#117)', { skip: process.platform !== 'win32' }, async () => {
  // PowerShell's first start and first process query on a CI runner can outlast the pack's time limit (#136), so both happen here, with a far longer one.
  const warmUp = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId | ConvertTo-Json'], { stdio: 'ignore', windowsHide: true, timeout: 60000 });
  assert.ifError(warmUp.error);
  const h = tempHome();
  const portFile = join(h.dir, 'port');
  const pid = Number(spawnSync(process.execPath, ['-e', PARENT], { env: { ...process.env, SERVER, PORT_FILE: portFile }, encoding: 'utf8' }).stdout);
  assert.ok(pid > 0, 'the server started');
  try {
    const ports = () => (existsSync(portFile) ? readFileSync(portFile, 'utf8') : '');
    for (const end = Date.now() + 20000; !ports() && Date.now() < end;) await sleep(50);
    assert.ok(ports(), 'the server is listening');
    const line = afterStop(call('TaskStop', { task_id: 'b1' })).split('\n').find((l) => l.includes(`pid ${pid},`));
    assert.ok(line, 'the server is in the list');
    const named = line.match(/port ([\d/]+):/)[1].split('/');
    for (const p of ports().split(',')) assert.ok(named.includes(p), `port ${p} is missing: ${line}`);
    assert.ok(line.includes('“dev”'), line);
  } finally {
    try { process.kill(pid); } catch {}
    h.done();
  }
});

test('listening ports are read from netstat whatever language Windows is in (#119)', () => {
  const netstat = (listening, established) => [
    '',
    '  TCP    0.0.0.0:135            0.0.0.0:0              ' + listening + '       1040',
    '  TCP    127.0.0.1:5173         0.0.0.0:0              ' + listening + '       4242',
    '  TCP    127.0.0.1:5173         127.0.0.1:50219        ' + established + '     4242',
    '  TCP    127.0.0.1:50219        127.0.0.1:5173         ' + established + '     4343',
    '  TCP    [::1]:5174             [::]:0                 ' + listening + '       4242',
    '  TCP    [::1]:50220            [::1]:5174             ' + established + '     4343',
    '  UDP    0.0.0.0:5353           *:*                                    4444',
    '',
  ].join('\r\n');
  const want = [[1040, ['135']], [4242, ['5173', '5174']]];
  assert.deepEqual([...pack.listeningPorts(netstat('LISTENING', 'ESTABLISHED'))], want);
  // German ABHÖREN: netstat writes it in the console's code page, so read as UTF-8 the Ö is lost.
  assert.deepEqual([...pack.listeningPorts(netstat('ABH�REN', 'HERGESTELLT'))], want);
});

test('a process list and a connection list of over 1 MB each are read whole (#144)', () => {
  const row = (from, to, state, pid) => `  TCP    ${from.padEnd(22)} ${to.padEnd(22)} ${state.padEnd(15)} ${pid}\r\n`;
  const busy = row('127.0.0.1:50219', '127.0.0.1:5173', 'TIME_WAIT', 0).repeat(20000);
  const idle = Array.from({ length: 2000 }, (_, i) => ({ ProcessId: i + 10000, ParentProcessId: 4, Name: 'other.exe', CommandLine: 'x'.repeat(1000) }));
  const server = { ProcessId: 4242, ParentProcessId: 4141, Name: 'node.exe', CommandLine: 'node server.js' };
  const printed = { 'powershell.exe': JSON.stringify([...idle, server]), netstat: busy + row('127.0.0.1:5173', '0.0.0.0:0', 'LISTENING', 4242) };
  for (const [bin, text] of Object.entries(printed)) assert.ok(text.length > 1 << 20, `${bin} prints over 1 MB`);
  assert.match(onWindows(printed, () => afterStop(call('TaskStop', { task_id: 'b1' }))), /pid 4242, port 5173: node server\.js/);
});

test('a process list that does not parse throws an error that says how it is broken, and quotes none of it', () => {
  const said = (text) => {
    try { pack.parseProcesses(text); } catch (e) { return [e.name, e.message]; }
    return null;
  };
  const why = (how) => ['Error', `the process list from PowerShell is not valid JSON: ${how}`];
  assert.deepEqual(said(''), why('it is empty'));
  assert.deepEqual(said('\r\n'), why('it is empty'));
  assert.deepEqual(said('[{"ProcessId":4,"CommandLine":"node --token s3cret'), why('it is cut short'));
  assert.deepEqual(said('WARNING: s3cret\r\n[{"ProcessId":4}]\r\n'), why('other text comes before it'));
  assert.deepEqual(said('[{"ProcessId":4,"CommandLine":"node "s3cret""}]\r\n'), why('it is broken inside'));
  assert.equal(said('[{"ProcessId":4}]\r\n'), null);
});
