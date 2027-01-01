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
  const cn = chineseReset(s, nowMs);
  if (cn !== undefined) return cn;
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
  // A time already gone says nothing about when to ask again.
  return when.getTime() > nowMs ? when.getTime() - nowMs : null;
}

// “将在 2027-01-01 17:28:36 UTC+8 重置”: date and zone optional, local time without one.
function chineseReset(s, nowMs) {
  const m = /(?:将在|将于|请在|请于)\s*(北京时间)?\s*(?:(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*)?(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?\s*(北京时间|(?:UTC|GMT)\s*[+-]\s*\d{1,2}(?::?\d{2})?|[+-]\d\d:?\d\d)?[^\n]{0,8}?(?:重置|恢复|刷新|再试|重试)/.exec(s);
  if (!m) return undefined;
  const [, beijing, year, month, day, hour, minute, second = '0', zone = beijing] = m;
  if (Number(hour) > 23 || Number(minute) > 59) return null;
  let offset = null; // minutes east of UTC
  if (zone === '北京时间') offset = 480;
  else if (zone) {
    const [, sign, h, min = '0'] = /([+-])\s*(\d{1,2})(?::?(\d{2}))?$/.exec(zone);
    offset = (sign === '-' ? -1 : 1) * (Number(h) * 60 + Number(min));
  }
  // The clock of the zone named, or of this computer.
  const wall = new Date(offset === null ? nowMs : nowMs + offset * 60_000);
  const get = name => wall[offset === null ? `get${name}` : `getUTC${name}`]();
  const y = year ? Number(year) : get('FullYear');
  const mo = year ? Number(month) - 1 : get('Month');
  const d = year ? Number(day) : get('Date');
  const at = (plus = 0) => (offset === null
    ? new Date(y, mo, d + plus, Number(hour), Number(minute), Number(second)).getTime()
    : Date.UTC(y, mo, d + plus, Number(hour), Number(minute), Number(second)) - offset * 60_000);
  let wait = at() - nowMs;
  // A clock time well behind means tomorrow; one just passed says nothing.
  if (!year && wait <= -3_600_000) wait = at(1) - nowMs;
  return wait > 0 ? wait : null;
}
