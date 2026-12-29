// What a session start may say once a week, kept as a date in one of the state files.
const WEEK = 7 * 864e5;

// A time after now (a clock that was set back) counts as none, or nothing would be due until then.
export const past = (iso, now) => { const t = Date.parse(iso || ''); return t <= now ? t : 0; };

// Marks `key` as told now, unless that was less than a week ago.
export function weekly(s, key, now) {
  if (now - past(s[key], now) < WEEK) return false;
  s[key] = new Date(now).toISOString();
  return true;
}
