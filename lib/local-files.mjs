// Reading files that a project names. Its text is anyone's, so nothing here may reach another machine
// (on Windows, opening a share can send it the person's sign-in hash), wait on a pipe or a device, or
// read without end. What can't be told to be safe is not read.
import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';

const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)\s*(?:[.:]|$)/i;

// Whether a path, as written, is a share or a device (//host, \\host, \\?\, \\.\, \??\, in any mix of
// slashes, or on Windows a name such as COM1). Decided on the text alone.
export function offLimits(path, platform = process.platform) {
  const p = String(path);
  return /^[\\/](?:[\\/]|\?\?[\\/])/.test(p) || (platform === 'win32' && p.split(/[\\/]/).some((part) => DEVICE.test(part)));
}

// A function that gives the place a path leads to with every symbolic link followed, or null when it
// isn't there or a link leads off this machine. Links are read one at a time, because any call that
// follows them itself would already have opened what they lead to.
export function placeFinder() {
  const plain = new Set();
  return (file) => {
    let at = file;
    for (let links = 0; links < 20; links++) {
      if (offLimits(at)) return null;
      at = resolve(at);
      let dir = parse(at).root;
      const parts = at.slice(dir.length).split(/[\\/]+/).filter(Boolean);
      let next = null;
      for (let i = 0; i < parts.length && next === null; i++) {
        const step = join(dir, parts[i]);
        if (!plain.has(step)) {
          try {
            if (lstatSync(step).isSymbolicLink()) {
              const to = readlinkSync(step);
              next = offLimits(to) ? to : resolve(dir, to, ...parts.slice(i + 1));
              continue;
            }
          } catch {
            return null;
          }
          plain.add(step);
        }
        dir = step;
      }
      if (next === null) return dir;
      at = next;
    }
    return null;
  };
}

export const MAX_BYTES = 256 * 1024;

// The text of a regular file of a sensible size, or null. One that says it is empty is taken at its word
// and not opened: some of the kernel's do, and wait when read.
export function readSmall(file) {
  try {
    const s = statSync(file);
    if (!s.isFile() || s.size > MAX_BYTES) return null;
    return s.size ? readFileSync(file, 'utf8') : '';
  } catch {
    return null;
  }
}

// `dir` and every folder above it.
export function foldersUp(dir) {
  const out = [dir];
  for (let up = dirname(dir); up !== out.at(-1); up = dirname(up)) out.push(up);
  return out;
}
