// One process at a time: a lock file in state/, created exclusively, holding its owner's pid and when it
// was taken. One older than a minute was left by a process that died, and is taken over (takeStaleLock).
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDir, paths } from './config.mjs';

const LOCK_STALE = 60000;
const lockAge = (f, text) => {
  const t = Date.parse(String(text).split(' ')[1]);
  if (Number.isFinite(t)) return Date.now() - t;
  try { return Date.now() - statSync(f).mtimeMs; } catch { return 0; }
};
// Takes over the lock at `f` if it still holds `seen`, the stale text read from it. The rename is the
// one atomic step: of two processes that both saw it stale, only one moves it. If what was moved isn't
// what was seen, another process took the stale lock over and holds it now, so it goes back.
export function takeStaleLock(f, seen) {
  const aside = `${f}.${process.pid}.${Date.now().toString(36)}.stale`;
  try { renameSync(f, aside); } catch { return false; }
  let moved = null;
  try { moved = readFileSync(aside, 'utf8'); } catch {}
  if (moved === seen) {
    rmSync(aside, { force: true });
    return true;
  }
  try { renameSync(aside, f); } catch { rmSync(aside, { force: true }); }
  return false;
}
// Runs `fn` holding state/<name> and returns what it returns, or null without running it when another
// process holds the lock. `wait`: how long to keep trying (milliseconds).
export function withLock(name, fn, { wait = 0 } = {}) {
  const f = join(paths().state, name);
  ensureDir(paths().state);
  const until = Date.now() + wait;
  for (let tries = 0; ; tries++) {
    try {
      const fd = openSync(f, 'wx');
      try { writeFileSync(fd, `${process.pid} ${new Date().toISOString()}`); } finally { closeSync(fd); }
      break;
    } catch {
      if (tries >= 100) return null;
      let seen = null;
      try { seen = readFileSync(f, 'utf8'); } catch {}
      if (seen !== null && lockAge(f, seen) > LOCK_STALE && takeStaleLock(f, seen)) continue;
      if (Date.now() >= until) {
        if (tries) return null;
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(f, { force: true });
  }
}
