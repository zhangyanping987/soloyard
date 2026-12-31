#!/usr/bin/env node
// Controlled local ComfyUI helper for art/media roles.
// Enforces loopback-only endpoint & output-path confinement so sandboxed CLIs never touch
// ComfyUI installation or model directories directly.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function isLoopbackEndpoint(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return (u.protocol === 'http:' || u.protocol === 'https:') &&
      ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export async function probeComfyUi(endpoint = 'http://127.0.0.1:8188', timeoutMs = 4000) {
  if (!isLoopbackEndpoint(endpoint)) {
    return { online: false, error: 'endpoint must be loopback (127.0.0.1 / localhost)' };
  }
  try {
    const res = await fetch(`${endpoint.replace(/\/$/, '')}/system_stats`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { online: false, status: res.status, error: `HTTP ${res.status}` };
    const stats = await res.json();
    return { online: true, devices: stats.devices ?? [], system: stats.system ?? {} };
  } catch (err) {
    return { online: false, error: err?.message ?? 'unreachable' };
  }
}

export async function runComfyWorkflow({ endpoint = 'http://127.0.0.1:8188', workflow, outDir, allowedRoot = null, timeoutMs = 300_000 }) {
  if (!isLoopbackEndpoint(endpoint)) throw new Error('Refusing non-loopback ComfyUI endpoint');
  const resolvedOut = path.resolve(outDir);
  if (allowedRoot) {
    const rel = path.relative(path.resolve(allowedRoot), resolvedOut);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Output directory ${outDir} escapes allowed root ${allowedRoot}`);
    }
  }
  const base = endpoint.replace(/\/$/, '');
  const submit = await fetch(`${base}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: workflow }),
  });
  if (!submit.ok) throw new Error(`ComfyUI /prompt failed: HTTP ${submit.status}`);
  const { prompt_id: promptId } = await submit.json();
  if (!promptId) throw new Error('ComfyUI did not return prompt_id');

  const deadline = Date.now() + timeoutMs;
  let outputs = null;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 2000));
    const hRes = await fetch(`${base}/history/${encodeURIComponent(promptId)}`);
    if (!hRes.ok) continue;
    const hData = await hRes.json();
    if (hData[promptId]?.outputs) {
      outputs = hData[promptId].outputs;
      break;
    }
  }
  if (!outputs) throw new Error(`Timed out waiting for ComfyUI prompt ${promptId}`);

  fs.mkdirSync(resolvedOut, { recursive: true });
  const saved = [];
  for (const nodeOut of Object.values(outputs)) {
    for (const item of [...(nodeOut.images ?? []), ...(nodeOut.gifs ?? [])]) {
      const ext = path.extname(item.filename).toLowerCase();
      if (!['.png', '.mp4'].includes(ext)) continue;
      const params = new URLSearchParams({
        filename: item.filename,
        subfolder: item.subfolder ?? '',
        type: item.type ?? 'output',
      });
      const fileRes = await fetch(`${base}/view?${params.toString()}`);
      if (!fileRes.ok) continue;
      const buf = Buffer.from(await fileRes.arrayBuffer());
      const safeName = path.basename(item.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      const dest = path.join(resolvedOut, safeName);
      fs.writeFileSync(dest, buf);
      saved.push(dest);
    }
  }
  return { promptId, saved };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const getFlag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : null;
  };
  if (args.includes('--probe')) {
    const endpoint = getFlag('--endpoint') ?? 'http://127.0.0.1:8188';
    const res = await probeComfyUi(endpoint);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.online ? 0 : 1);
  }
  const workflowPath = getFlag('--workflow');
  const outDir = getFlag('--out');
  if (!workflowPath || !outDir) {
    console.error('Usage: comfyui-tool.mjs --probe [--endpoint URL] | --workflow file.json --out dir [--endpoint URL] [--allowed-root dir]');
    process.exit(2);
  }
  const workflow = JSON.parse(fs.readFileSync(workflowPath, 'utf8'));
  const result = await runComfyWorkflow({
    endpoint: getFlag('--endpoint') ?? 'http://127.0.0.1:8188',
    workflow,
    outDir,
    allowedRoot: getFlag('--allowed-root'),
  });
  console.log(JSON.stringify(result, null, 2));
}
