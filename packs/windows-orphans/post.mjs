// windows-orphans: on Windows, stopping a background task ends its shell but not the node process
// that npx/pnpm started, which keeps its port. After TaskStop, name any listening node.exe whose
// parent is gone, so the session ends it now instead of hitting EADDRINUSE later.
import { execFileSync } from 'node:child_process';
import { BUFFER } from '../../lib/spawn.mjs';

// Throws rather than skipping the check: the hook logs what a pack throws, and doctor shows it. A
// JSON error's own message quotes the text, here people's command lines, so the hook would cut it.
export function parseProcesses(text) {
  try {
    return JSON.parse(text);
  } catch {
    const t = text.trim();
    const how = !t ? 'it is empty' : !t.startsWith('[') ? 'other text comes before it' : !t.endsWith(']') ? 'it is cut short' : 'it is broken inside';
    throw new Error(`the process list from PowerShell is not valid JSON: ${how}`);
  }
}

// Listening ports by process id. Windows translates netstat's state column (a German one says
// ABHÖREN), so a listening row is known by its foreign address: 0.0.0.0:0 or [::]:0 (#119).
export function listeningPorts(netstat) {
  const ports = new Map();
  for (const l of netstat.split('\n')) {
    const m = l.match(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s.*\s(\d+)\s*$/);
    if (m) ports.set(+m[2], [...(ports.get(+m[2]) || []), m[1]]);
  }
  return ports;
}

export default function afterStop(input) {
  if (process.platform !== 'win32') return null;
  if (!/^(TaskStop|KillShell|KillBash)$/.test(input.tool_name)) return null;
  // Without UTF-8, Windows PowerShell writes to a pipe in the console's code page. Many (437, 850)
  // turn a curly quote in a command line into a plain ", after ConvertTo-Json's escaping (#117).
  const ps = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const procs = parseProcesses(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 12000, maxBuffer: BUFFER, windowsHide: true }));
  const alive = new Set(procs.map((p) => p.ProcessId));
  // No `-p TCP`: it leaves out IPv6, where a server on `localhost` often listens.
  const ports = listeningPorts(execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 5000, maxBuffer: BUFFER, windowsHide: true }));
  const orphans = procs.filter((p) => /^node(\.exe)?$/i.test(p.Name) && ports.has(p.ProcessId) && !alive.has(p.ParentProcessId));
  if (!orphans.length) return null;
  const list = orphans.map((p) => `  pid ${p.ProcessId}, port ${[...new Set(ports.get(p.ProcessId))].join('/')}: ${(p.CommandLine || '').slice(0, 160)}`).join('\n');
  return (
    'TaskStop on Windows leaves the node process that npx/pnpm started still running. These node processes are listening and their parent is gone:\n' +
    list +
    '\nIf one is the server you just stopped, end it with PowerShell `Stop-Process -Id <pid> -Force`. Leave any you did not start.'
  );
}
