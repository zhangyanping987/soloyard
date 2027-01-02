// External Webhook notification helper (Feishu / DingTalk / WeCom / generic JSON).
// Validates destination URLs and resolved IPs (DNS-pinning against SSRF/rebinding),
// rejects redirects, validates bot business codes, and never exposes webhook secrets.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { URL } from 'node:url';

const MAX_WEBHOOK_URL_LEN = 1024;
const MAX_RESPONSE_BYTES = 16_384;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function stripBrackets(hostname) {
  return String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function parseIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some(n => n > 255)) return null;
  return parts;
}

function isBlockedIpv4(parts) {
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function extractMappedIpv4(ipv6) {
  const lower = ipv6.toLowerCase().split('%')[0];
  if (lower.startsWith('::ffff:')) {
    const rest = lower.slice(7);
    const dotted = parseIpv4(rest);
    if (dotted) return dotted;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
    }
  }
  return null;
}

export function isBlockedIp(rawIp, { allowLoopback = false } = {}) {
  const ip = stripBrackets(rawIp).split('%')[0];
  const fam = net.isIP(ip);
  if (!fam) return true;
  if (fam === 4) {
    const parts = parseIpv4(ip);
    if (!parts) return true;
    if (allowLoopback && parts[0] === 127) return false;
    return isBlockedIpv4(parts);
  }
  // IPv6
  if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return true;
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return !allowLoopback;
  const mapped = extractMappedIpv4(ip);
  if (mapped) {
    if (allowLoopback && mapped[0] === 127) return false;
    return isBlockedIpv4(mapped);
  }
  const firstGroup = parseInt(ip.split(':')[0] || '0', 16);
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isBlockedHostname(hostname) {
  const host = stripBrackets(hostname);
  if (!host) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;
  return false;
}

export function validateWebhookUrl(raw, { allowLoopback = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('推送地址不能为空');
  if (text.length > MAX_WEBHOOK_URL_LEN) throw new Error('推送地址过长');
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new Error('推送地址格式不对');
  }
  if (u.username || u.password) {
    throw new Error('推送地址不安全，已拦截');
  }
  const hostname = stripBrackets(u.hostname);
  const isLoopbackName = LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost');
  if (u.protocol === 'http:') {
    if (!(allowLoopback && isLoopbackName)) {
      throw new Error('推送地址只支持 https:// 链接');
    }
  } else if (u.protocol !== 'https:') {
    throw new Error('推送地址只支持 https:// 链接');
  }
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname, { allowLoopback })) {
      throw new Error('推送地址不安全，已拦截');
    }
  } else if (isLoopbackName) {
    if (!allowLoopback) throw new Error('推送地址不安全，已拦截');
  } else if (isBlockedHostname(hostname)) {
    throw new Error('推送地址不安全，已拦截');
  }
  return u.toString();
}

export async function resolvePinnedWebhookAddress(safeUrl, { allowLoopback = false, lookupFn = dns.lookup } = {}) {
  const u = new URL(safeUrl);
  const hostname = stripBrackets(u.hostname);
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname, { allowLoopback })) throw new Error('推送地址不安全，已拦截');
    return { address: hostname, family: net.isIP(hostname), url: u };
  }
  let records;
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('推送地址无法解析');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('推送地址无法解析');
  }
  for (const r of records) {
    if (!r?.address || isBlockedIp(r.address, { allowLoopback })) {
      throw new Error('推送地址不安全，已拦截');
    }
  }
  return { address: records[0].address, family: records[0].family || net.isIP(records[0].address), url: u };
}

export function maskWebhookUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { hasWebhook: false };
  try {
    const u = new URL(text);
    return { hasWebhook: true, webhookHost: u.host };
  } catch {
    return { hasWebhook: false };
  }
}

export function detectWebhookKind(url) {
  try {
    const host = new URL(String(url ?? '')).hostname.toLowerCase();
    if (host === 'open.feishu.cn' || host === 'open.larksuite.com' || host.endsWith('.feishu.cn') || host.endsWith('.larksuite.com')) return 'feishu';
    if (host === 'oapi.dingtalk.com' || host.endsWith('.dingtalk.com')) return 'dingtalk';
    if (host === 'qyapi.weixin.qq.com' || host.endsWith('.weixin.qq.com')) return 'wecom';
  } catch { /* fall through */ }
  return 'generic';
}

export function formatWebhookPayload(kind, event = {}) {
  const level = String(event.level ?? 'info');
  const repo = String(event.repo ?? '').trim();
  const task = event.task ? `#${event.task}` : '';
  const conclusion = String(event.conclusion ?? event.title ?? event.code ?? 'Soloyard 提醒').trim();
  const action = String(event.action ?? '').trim();
  const at = event.at || new Date().toISOString();
  const prefix = level === 'bad' ? '[异常]' : level === 'warn' ? '[提醒]' : '[通知]';
  const scope = [repo, task].filter(Boolean).join(' ');
  const text = [
    `${prefix} ${conclusion}`,
    scope ? `项目：${scope}` : '',
    action ? `建议：${action}` : '',
  ].filter(Boolean).join('\n');

  if (kind === 'feishu') {
    return { msg_type: 'text', content: { text } };
  }
  if (kind === 'dingtalk' || kind === 'wecom') {
    return { msgtype: 'text', text: { content: text } };
  }
  return {
    event: String(event.code ?? event.event ?? 'alert'),
    level,
    repo,
    task: event.task ?? null,
    title: conclusion,
    text,
    at,
  };
}

function checkBotBusinessStatus(kind, bodyText) {
  if (!bodyText || (kind !== 'feishu' && kind !== 'dingtalk' && kind !== 'wecom')) return null;
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (kind === 'feishu') {
    const code = data.code ?? data.StatusCode;
    if (code !== undefined && Number(code) !== 0) return `机器人接口返回错误（code ${Number(code) || 'unknown'}）`;
  } else if (kind === 'dingtalk' || kind === 'wecom') {
    if (data.errcode !== undefined && Number(data.errcode) !== 0) return `机器人接口返回错误（code ${Number(data.errcode) || 'unknown'}）`;
  }
  return null;
}

function postPinned(url, address, family, bodyStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
    const hostname = stripBrackets(url.hostname);
    const req = mod.request({
      protocol: url.protocol,
      host: address,
      hostname: address,
      port,
      method: 'POST',
      path: `${url.pathname}${url.search}`,
      family,
      servername: net.isIP(hostname) ? undefined : hostname,
      headers: {
        Host: url.host,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
      timeout: timeoutMs,
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        if (total < MAX_RESPONSE_BYTES) {
          const remain = MAX_RESPONSE_BYTES - total;
          chunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
        }
        total += chunk.length;
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
    req.on('error', reject);
    req.end(bodyStr);
  });
}

async function readBoundedText(res) {
  try {
    if (typeof res?.text !== 'function') return '';
    const txt = await res.text();
    return String(txt ?? '').slice(0, MAX_RESPONSE_BYTES);
  } catch {
    return '';
  }
}

export async function sendWebhookNotification(url, event = {}, { fetchFn = null, lookupFn = dns.lookup, timeoutMs = 10_000, allowLoopback = false } = {}) {
  const safeUrl = validateWebhookUrl(url, { allowLoopback });
  const pinned = await resolvePinnedWebhookAddress(safeUrl, { allowLoopback, lookupFn });
  const kind = detectWebhookKind(safeUrl);
  const host = pinned.url.host;
  const bodyStr = JSON.stringify(formatWebhookPayload(kind, event));
  try {
    let status = 0;
    let ok = false;
    let bodyText = '';
    if (typeof fetchFn === 'function') {
      const res = await fetchFn(safeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res?.status ?? 0;
      ok = Boolean(res?.ok);
      if (ok) bodyText = await readBoundedText(res);
    } else {
      const res = await postPinned(pinned.url, pinned.address, pinned.family, bodyStr, timeoutMs);
      status = res.status;
      ok = res.ok;
      bodyText = res.body;
    }
    if (status >= 300 && status < 400) {
      return { ok: false, status, kind, host, error: '推送地址发生了跳转，已拦截' };
    }
    if (!ok) {
      return { ok: false, status, kind, host, error: `对方返回 HTTP ${status}` };
    }
    const bizErr = checkBotBusinessStatus(kind, bodyText);
    if (bizErr) return { ok: false, status, kind, host, error: bizErr };
    return { ok: true, status, kind, host };
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { ok: false, status: 0, kind, host, error: timedOut ? '推送超时' : '推送失败' };
  }
}
