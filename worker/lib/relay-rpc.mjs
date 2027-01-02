// One encrypted question to another computer through the cloud server, which cannot read it.
import { deriveRelayBaseUrl } from './config-store.mjs';
import { decryptTunnelPayload, encryptTunnelPayload } from './tunnel-crypto.mjs';

export async function relayRpc(runner, targetNode, secret, payload, timeoutMs = 15_000) {
  const trig = runner?.config?.trigger ?? {};
  const relayBase = deriveRelayBaseUrl(trig);
  const hubToken = trig.token ?? (trig.tokenEnv ? process.env[trig.tokenEnv] ?? '' : '');
  if (trig.mode !== 'bell-sse' || !relayBase || !hubToken) {
    throw new Error('这台电脑还没连上云服务器，先在「设置中心 → 通知与汇报」里连上');
  }
  const res = await fetch(`${relayBase}/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${hubToken}`,
    },
    body: JSON.stringify({
      from: runner?.config?.pc ?? 'local',
      to: targetNode,
      timeoutMs,
      box: encryptTunnelPayload({ ...payload, acceptGzip: true }, secret),
    }),
    signal: AbortSignal.timeout(timeoutMs + 4_000),
  });
  let rawText;
  try {
    rawText = await res.text();
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`云中继读取响应超时（${timeoutMs}ms）`);
    }
    throw new Error(`云中继传输中断：${err?.message ?? '连接断开'}`);
  }
  let envelope = null;
  try {
    envelope = rawText ? JSON.parse(rawText) : null;
  } catch {
    envelope = null;
  }
  if (!res.ok) {
    throw new Error(envelope?.error || `云中继返回 HTTP ${res.status}`);
  }
  if (!envelope || typeof envelope !== 'object' || !envelope.box || typeof envelope.box !== 'object') {
    throw new Error('云中继响应不完整（缺少加密信封），稍后重试');
  }
  try {
    return decryptTunnelPayload(envelope.box, secret);
  } catch (err) {
    if (err?.code === 'AUTH_FAILED') {
      throw new Error('云隧道解密失败：访问密钥不匹配，请重新复制最新配对码');
    }
    throw new Error(`云中继响应异常（${err?.message ?? '信封损坏'}），稍后重试`);
  }
}
