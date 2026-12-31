// Tools mix log lines into their JSON answers. Returns the last object that fits, or null.
export function parseJsonLoose(output, fits = () => true) {
  const text = String(output ?? '').trim();
  const tryOne = s => { try { const o = JSON.parse(s); return o && typeof o === 'object' && fits(o) ? o : null; } catch { return null; } };
  const whole = tryOne(text);
  if (whole) return whole;
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!/^[{[]/.test(line)) continue;
    const o = tryOne(line);
    if (o) return o;
  }
  // A pretty-printed object after some log lines.
  const start = text.search(/^[{[]\s*$/m);
  return start >= 0 ? tryOne(text.slice(start)) : null;
}
