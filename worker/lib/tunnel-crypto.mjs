// Zero-dependency End-to-End Encryption (AES-256-GCM) for bell-relay control tunnels.
// Only the Hub and Worker holding the peer's accessToken can encrypt/decrypt RPC payloads.
// The relay server only sees opaque ciphertext envelopes { v: 1, iv, tag, ct }.
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const GZIP_MIN_BYTES = 1024;
const MAX_GUNZIP_BYTES = 8 * 1024 * 1024;

export function deriveTunnelKey(accessToken) {
  const secret = String(accessToken ?? '').trim();
  if (!secret) throw new Error('没有配对密钥，连不上那台电脑');
  return crypto.createHash('sha256').update(`agent-fleet-e2e-v1:${secret}`, 'utf8').digest();
}

export function encryptTunnelPayload(payload, accessToken, { compress = false } = {}) {
  const key = deriveTunnelKey(accessToken);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  let plaintext = raw;
  let zipped = false;
  if (compress && raw.length >= GZIP_MIN_BYTES) {
    const gz = zlib.gzipSync(raw);
    if (gz.length < raw.length) {
      plaintext = gz;
      zipped = true;
    }
  }
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    ...(zipped ? { z: 1 } : {}),
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  };
}

export function decryptTunnelPayload(box, accessToken) {
  if (!box || typeof box !== 'object' || box.v !== 1 || !box.iv || !box.tag || typeof box.ct !== 'string') {
    const err = new Error('无效的加密隧道信封');
    err.code = 'INVALID_ENVELOPE';
    throw err;
  }
  const key = deriveTunnelKey(accessToken);
  const iv = Buffer.from(String(box.iv), 'base64url');
  const tag = Buffer.from(String(box.tag), 'base64url');
  const ct = Buffer.from(String(box.ct), 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    const err = new Error('加密隧道参数长度异常');
    err.code = 'INVALID_ENVELOPE';
    throw err;
  }
  let decrypted;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    decrypted = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch (cause) {
    const err = new Error('加密隧道认证失败');
    err.code = 'AUTH_FAILED';
    err.cause = cause;
    throw err;
  }
  const plaintext = box.z === 1
    ? zlib.gunzipSync(decrypted, { maxOutputLength: MAX_GUNZIP_BYTES }).toString('utf8')
    : decrypted.toString('utf8');
  return JSON.parse(plaintext);
}
