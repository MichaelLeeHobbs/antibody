// The one thing antibody approves: a call that is a plain `antibody note ...` and nothing else. It is
// matched whole against what is known to be harmless, never searched for what isn't.
import { CLI } from './config.mjs';

// A quoted argument is refused for any character that means something to bash, zsh, PowerShell or, for
// the antibody.cmd shim, cmd.exe, although most mean nothing inside quotes there: PowerShell hands
// "a&calc" to the shim with its quotes taken off, and closes a string at a curly quote as at a straight
// one. Controls, line and paragraph separators and invisible characters are out too.
const UNSAFE = '$`\\\\;&|<>^%!\\p{C}\\p{Zl}\\p{Zp}\\u2018-\\u201f';
const WORD = `[A-Za-z0-9_./:+-]+|"[^"${UNSAFE}]*"|'[^'"${UNSAFE}]*'`;
const NOTE = new RegExp(`^note(?: +(?:${WORD}))+ *$`, 'u');
// The full form names the plugin's own folder in double quotes, where these would not be plain text.
const PLAIN_CLI = !/["$`!%\\\p{C}]/u.test(CLI.slice('node "'.length, -1));
// The input fields that change nothing about how the command runs. dangerouslyDisableSandbox does.
const FIELDS = new Set(['command', 'description', 'timeout']);

export function isPlainNote(tool, input) {
  const command = input?.command;
  if ((tool !== 'Bash' && tool !== 'PowerShell') || typeof command !== 'string') return false;
  if (Object.entries(input).some(([k, v]) => !FIELDS.has(k) && v)) return false;
  const cli = ['antibody ', ...(PLAIN_CLI ? [`${CLI} `] : [])].find((c) => command.startsWith(c));
  return Boolean(cli) && NOTE.test(command.slice(cli.length));
}
