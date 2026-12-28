import { spawnSync } from 'node:child_process';

// How much a program may print before Node kills it (ENOBUFS). Node's own default, 1 MB, is within
// reach of a listing that grows with the machine or the repository. The time limit is what bounds a
// call; this only keeps a runaway one out of memory.
export const BUFFER = 64 << 20;

// Runs a program under a time limit: what it printed, or null when it failed, timed out, isn't
// installed or printed more than `maxBuffer`.
export function runFor(bin, args, { timeout, maxBuffer = BUFFER } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer });
  return r.error || r.status !== 0 ? null : r.stdout;
}
