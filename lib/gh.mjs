// The gh command line, which files an issue on antibody's repository from the person's own account.
import { spawnSync } from 'node:child_process';
import { REPO } from './update.mjs';

// ANTIBODY_GH names a Node script that stands in for gh, so a test never posts anything.
export const gh = (...a) => (process.env.ANTIBODY_GH ? spawnSync(process.execPath, [process.env.ANTIBODY_GH, ...a], { encoding: 'utf8' }) : spawnSync('gh', a, { encoding: 'utf8', shell: false }));

// Whether gh can file `file`: `problem` says what is missing, and `manual` how to file it by hand.
export function ghReady(file) {
  const manual = `Paste ${file} into a new issue at https://github.com/${REPO}/issues/new instead.`;
  if (gh('--version').status !== 0) return { manual, problem: `gh isn't installed. ${manual}` };
  if (gh('auth', 'status').status !== 0) return { manual, problem: `gh isn't signed in (run: gh auth login). ${manual}` };
  return { manual, problem: null };
}
