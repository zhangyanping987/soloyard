import { BellSseTrigger } from './bell-sse.mjs';
import { BranchPollTrigger } from './direct.mjs';

export function createTrigger(config, callbacks) {
  const trig = config.trigger ?? { mode: 'direct' };
  const mode = trig.mode ?? 'direct';
  if (mode === 'bell-sse') {
    const token = trig.token ?? (trig.tokenEnv ? process.env[trig.tokenEnv] ?? '' : '');
    return new BellSseTrigger({
      pc: config.pc,
      url: trig.url,
      ackUrl: trig.ackUrl,
      token,
      cursorFile: callbacks.cursorFile,
      debounceMs: trig.debounceMs ?? 30_000,
      degradeAfterMs: trig.degradeAfterMs ?? 5 * 60_000,
      safetySyncMs: trig.safetySyncMs ?? 5 * 60_000,
      onChange: callbacks.onChange,
      onResync: callbacks.onResync,
      onRpc: callbacks.onRpc,
      onStateChange: callbacks.onStateChange,
    });
  }
  return new BranchPollTrigger({
    mode,
    projects: callbacks.projects,
    readTip: callbacks.readTip,
    pollIntervalMs: trig.pollIntervalMs ?? 60_000,
    onChange: callbacks.onChange,
    onResync: callbacks.onResync,
    onStateChange: callbacks.onStateChange,
  });
}
