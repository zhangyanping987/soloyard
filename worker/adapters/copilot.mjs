import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, searchDirs } from '../lib/platform.mjs';
import { createSimpleAdapter, probeVersion } from './base.mjs';

const COPILOT_SHIM_SEGMENT_RE = /(?:^|[\\/])copilot-shim(?:[\\/]|$)/i;

function isVsCodeCopilotShim(candidatePath) {
  try {
    const resolved = fs.realpathSync(candidatePath);
    return COPILOT_SHIM_SEGMENT_RE.test(resolved);
  } catch {
    return COPILOT_SHIM_SEGMENT_RE.test(candidatePath);
  }
}

export function findRealCopilotBinary(dirs = searchDirs()) {
  const exts = IS_WIN ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `copilot${ext}`);
      try {
        if (!fs.statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      if (isVsCodeCopilotShim(full)) continue;
      return full;
    }
  }
  return null;
}

const base = createSimpleAdapter({
  name: 'copilot',
  displayName: 'GitHub Copilot CLI',
  binaries: ['copilot'],
  loginCommand: 'copilot login',
  lazyAuth: true,
  supportsResume: true,
  pinsSessionId: true,
  supportsEffort: true,
  effortNeedsModel: true, // its own "auto" choice refuses an effort
  buildArgs: ({ prompt, model, effort, sessionId }) => [
    '-p', prompt,
    '--allow-all-tools',
    '-s',
    ...(sessionId ? ['--session-id', sessionId] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--reasoning-effort', effort] : []),
  ],
});

export default {
  ...base,
  detect() {
    const bin = findRealCopilotBinary();
    if (!bin) return { installed: false, bin: null, version: null };
    return { installed: true, bin, version: probeVersion(bin, ['--version']) };
  },
};
