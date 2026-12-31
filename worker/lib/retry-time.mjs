// "try again at 2:52 PM", "try again at Jan 3rd, 2027 9:05 AM", "try again in 3 days 4 hours".
// Returns the wait in ms, or null when the text names no time. Clock times are local, as the CLIs print them.
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function parseRetryAfterMs(text, nowMs = Date.now()) {
  const s = String(text ?? '');
  const span = /(?:try again|resets?|available again) in ((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b[\s,]*(?:and\s+)?)+)/i.exec(s)?.[1];
  if (span) {
    let ms = 0;
    for (const [, n, unit] of span.matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * UNIT_MS[unit.toLowerCase()];
    return ms > 0 ? ms : null;
  }
  const at = /(?:try again|resets?|available again) at (?:([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (?:at )?)?(\d{1,2}):(\d{2})\s*([ap]m)?/i.exec(s);
  if (!at) return null;
  const [, mon, day, year, hour, minute, half] = at;
  let h = Number(hour);
  if (half) h = (h % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  if (h > 23 || Number(minute) > 59) return null;
  const when = new Date(nowMs);
  if (mon) {
    const m = MONTHS.indexOf(mon.toLowerCase());
    if (m < 0) return null;
    when.setFullYear(Number(year), m, Number(day));
  }
  when.setHours(h, Number(minute), 0, 0);
  if (!mon && when.getTime() <= nowMs) when.setDate(when.getDate() + 1);
  return Math.max(0, when.getTime() - nowMs);
}
