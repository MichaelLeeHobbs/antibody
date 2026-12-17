// Which rule answers when two match the same call: the most specific one, so the file a rule happens
// to sit in doesn't decide (#110, #115). docs/design.md, "When two rules match", has the order and why.

// The least text a regex needs to match: literal characters only, the shortest branch of an
// alternation, nothing for a class, an anchor, a negative lookaround or an optional part. Plain
// pattern length would rank `push|pull|fetch` above `push`, though it matches more.
export function literalLength(src) {
  const s = String(src);
  let i = 0;
  const quantified = (n) => {
    const q = /^(?:[*?]|\+|\{(\d+)(?:,\d*)?\})\??/.exec(s.slice(i, i + 24));
    if (!q) return n;
    i += q[0].length;
    return /^[*?]/.test(q[0]) || Number(q[1]) === 0 ? 0 : n;
  };
  const alternatives = () => {
    let least = Infinity;
    let here = 0;
    while (i < s.length && s[i] !== ')') {
      if (s[i] === '|') { least = Math.min(least, here); here = 0; i++; } else here += quantified(atom());
    }
    return Math.min(least, here);
  };
  const atom = () => {
    const c = s[i++];
    if (c === '(') {
      const open = /^\?(?:[:=!]|<[=!]|<[^>]*>)/.exec(s.slice(i))?.[0] || '';
      i += open.length;
      const inner = alternatives();
      i++;
      return open.endsWith('!') ? 0 : inner;
    }
    if (c === '[') {
      while (i < s.length && s[i] !== ']') i += s[i] === '\\' ? 2 : 1;
      i++;
      return 0;
    }
    if (c === '\\') {
      const e = s[i++];
      const code = e === 'x' ? 2 : e === 'u' ? 4 : 0;
      i += code;
      return code || (e && !/\w/.test(e)) ? 1 : 0;
    }
    return c === '.' || c === '^' || c === '$' ? 0 : 1;
  };
  let n = alternatives();
  // A stray `)` is no valid regex, so its rule never fires; this only has to end.
  while (i < s.length) { i++; n += alternatives(); }
  return n;
}

const list = (v) => [].concat(v ?? []);
const bySize = (x, y) => y.text - x.text || y.conditions - x.conditions || x.branches - y.branches;
// The `|`s of a regex, leaving out an escaped one and one inside a class.
const pipes = (re) => [...String(re).matchAll(/\\.|\[(?:\\.|[^\]\\])*\]|(\|)/gs)].filter((x) => x[1]).length;

// What one `match` object asks of a call: the literal text it needs, how many conditions it sets, and
// how many other ways it leaves to meet them.
function weigh(match) {
  const sum = { text: 0, conditions: 0, branches: 0 };
  const add = (text = 0, branches = 0) => { sum.text += text; sum.conditions++; sum.branches += branches; };
  const regex = (re, extra = 0) => add(extra + literalLength(re), pipes(re));
  // `name: git` with `command: ^git\s+push` asks for "git" once, and the same goes for a flag.
  const spelled = (w) => [match.command, match.raw].some((re) => typeof re === 'string' && re.includes(String(w)));
  const size = (w) => (spelled(w) ? 0 : String(w).length);
  const oneOf = (words) => add(Math.min(...words.map(size)), words.length - 1);
  for (const [key, v] of Object.entries(match || {})) {
    if (key === 'name') {
      if (Array.isArray(v)) oneOf(v);
      else if (spelled(v)) add();
      else regex(v);
    } else if (['command', 'raw', 'whole', 'next', 'redirect', 'filePath'].includes(key)) regex(v);
    else if (key === 'hasFlag' || key === 'repeatedFlag') for (const f of list(v)) add(size(f));
    else if (key === 'anyFlag') oneOf(list(v));
    else if (key === 'flagValue') for (const [f, re] of Object.entries(v)) regex(re, size(f));
    else if (key === 'input') for (const re of Object.values(v)) regex(re);
    else if (key === 'notInput') for (const _ of Object.values(v)) add();
    else if (key === 'any') {
      const ways = list(v).map(weigh).sort(bySize);
      const loosest = ways.pop();
      if (loosest) for (const k of Object.keys(sum)) sum[k] += loosest[k];
      sum.branches += ways.length;
    } else for (const _ of list(v)) add(); // notRaw, notWhole, lacksFlag, not, stage, noInput: they narrow, and need no text
  }
  return sum;
}

// How specific a rule is. A rule that is code (a shipped rule, a local guard) has no `match` to
// measure, so it ranks below every data rule.
export function specificity(rule) {
  const none = { text: -1, conditions: 0, branches: 0 };
  if (!rule.match) return none;
  try {
    const sum = weigh(rule.match);
    return Number.isFinite(sum.text) ? { ...sum, conditions: sum.conditions + Object.keys(rule.scope || {}).length } : none;
  } catch {
    return none; // a match that can't be read must not stop the others' answers
  }
}

// A shipped ask comes first whatever it measures: its text tells the person what they are approving,
// and a session can add a local rule. A shipped rewrite comes first because the local ones were
// written against what it leaves.
export const shippedFirst = (a, b, action) => (action === 'ask' || action === 'rewrite' ? (b.source === 'pack') - (a.source === 'pack') : 0);

// Negative when `a` answers before `b` for `action`, 0 on a tie (which the order they loaded in breaks).
export const compare = (a, b, action) => shippedFirst(a, b, action) || bySize(specificity(a), specificity(b));
