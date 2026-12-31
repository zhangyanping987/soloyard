// Who is really asking? A connection from 127.0.0.1 is not proof that the person at this computer
// sent it: any website open in their browser, or a reverse proxy on this machine, connects from there too.

function hostnameOf(host) {
  try { return new URL(`http://${host}`).hostname.toLowerCase(); } catch { return ''; }
}

export function isLocalHostname(name) {
  return name === 'localhost' || name.endsWith('.localhost') || name === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(name);
}

// A page on a hostile domain can point that domain at 127.0.0.1 (DNS rebinding); its Host header gives it away.
// Requests passed on by a proxy come from someone else as well. Both have to bring the access token.
export function isLocalRequest(req) {
  const addr = String(req.socket?.remoteAddress ?? '');
  if (addr !== '127.0.0.1' && addr !== '::1' && addr !== '::ffff:127.0.0.1') return false;
  const h = req.headers;
  if (h.forwarded || h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-real-ip']) return false;
  return isLocalHostname(hostnameOf(h.host ?? ''));
}

// Browsers name the page a request came from. Programs such as the MCP server and the CLI send neither header.
export function isForeignPage(req) {
  const { origin, host } = req.headers;
  if (origin !== undefined) {
    try { return new URL(origin).host.toLowerCase() !== String(host ?? '').toLowerCase(); } catch { return true; }
  }
  const site = req.headers['sec-fetch-site'];
  return site === 'cross-site' || site === 'same-site';
}
