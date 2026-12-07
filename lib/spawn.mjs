import { spawnSync } from 'node:child_process';

// Runs a program under a time limit: what it printed, or null when it failed, timed out, isn't
// installed or printed more than `maxBuffer` (spawnSync's own default when not given).
export function runFor(bin, args, { timeout, maxBuffer } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout, windowsHide: true, ...(maxBuffer ? { maxBuffer } : {}) });
  return r.error || r.status !== 0 ? null : r.stdout;
}
