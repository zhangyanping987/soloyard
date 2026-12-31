import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createAccountManager,
  extractQuotaHintFromText,
  parseQuotaCommandOutput,
} from '../worker/lib/accounts.mjs';
import { loadCliEnv, saveCliEnv } from '../worker/lib/cli-auth.mjs';
import { sanitizeEnv, wrapSandbox } from '../worker/lib/platform.mjs';

test('extractQuotaHintFromText & parseQuotaCommandOutput extract reset time, ratios, and credits', () => {
  const h1 = extractQuotaHintFromText("You've hit your limit · resets 11pm (Asia/Taipei)");
  assert.ok(h1?.resetText);
  assert.match(h1.resetText, /resets 11pm/i);

  const h2 = extractQuotaHintFromText('剩余额度: 45/100 积分: 320');
  assert.equal(h2.remaining, 45);
  assert.equal(h2.limit, 100);
  assert.equal(h2.usedPct, 55);
  assert.equal(h2.credits, 320);

  const h3 = extractQuotaHintFromText('Rate limit exceeded, retry-after: 120s');
  assert.equal(h3.cooldownMs, 120_000);

  const q = parseQuotaCommandOutput('{"remaining":20,"limit":100,"unit":"req","credits":88}', '', 0);
  assert.equal(q.ok, true);
  assert.equal(q.quota.remaining, 20);
  assert.equal(q.quota.limit, 100);
  assert.equal(q.quota.usedPct, 80);
  assert.equal(q.credits, 88);
});

test('per-account cli-env and sandbox XDG/accountsRoot isolation keep sibling accounts separate', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acct-iso-'));
  const dataDir = path.join(tmp, 'data');
  const workdir = path.join(tmp, 'work');
  const accountsRoot = path.join(dataDir, 'accounts');
  const acctA = path.join(accountsRoot, 'claude', 'work');
  fs.mkdirSync(acctA, { recursive: true });
  fs.mkdirSync(workdir, { recursive: true });
  try {
    saveCliEnv(dataDir, 'claude', { ANTHROPIC_API_KEY: 'key-default' });
    saveCliEnv(dataDir, 'claude', { ANTHROPIC_API_KEY: 'key-work' }, 'work');
    assert.equal(loadCliEnv(dataDir, 'claude').ANTHROPIC_API_KEY, 'key-default');
    assert.equal(loadCliEnv(dataDir, 'claude', 'work').ANTHROPIC_API_KEY, 'key-work');

    const env = sanitizeEnv(process.env, { cliHome: acctA });
    assert.equal(env.HOME, acctA);
    assert.equal(env.XDG_CONFIG_HOME, path.join(acctA, '.config'));
    assert.equal(env.XDG_DATA_HOME, path.join(acctA, '.local', 'share'));
    assert.equal(env.XDG_CACHE_HOME, path.join(acctA, '.cache'));

    const wrapped = wrapSandbox('echo', ['hi'], { workdir, cliHome: acctA, accountsRoot, useBwrap: true });
    if (wrapped.sandboxed) {
      const tmpfsIdx = wrapped.args.findIndex((a, i) => a === '--tmpfs' && wrapped.args[i + 1] === accountsRoot);
      const bindIdx = wrapped.args.findIndex((a, i) => a === '--bind' && wrapped.args[i + 1] === acctA);
      assert.ok(tmpfsIdx >= 0, 'accountsRoot should be masked with --tmpfs');
      assert.ok(bindIdx > tmpfsIdx, 'active cliHome must be bound AFTER --tmpfs accountsRoot');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createAccountManager supports implicit default, quotaCommand guard, credits sync, switching, deletion, and autoFailover', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acct-mgr-'));
  const dataDir = path.join(tmp, 'data');
  try {
    const config = { pc: 'node-1', cliAccounts: {}, multiAccount: true };
    const audits = [];
    let saved = 0;
    const mgr = createAccountManager({
      config,
      dataDir,
      baseDir: tmp,
      onSaveConfig: () => { saved += 1; },
      onAudit: e => audits.push(e),
    });

    // Implicit default exists
    const initial = mgr.listAccounts({ clis: [{ name: 'claude', displayName: 'Claude', installed: true }] });
    assert.equal(initial.clis[0].accounts.length, 1);
    assert.equal(initial.clis[0].activeAccountId, 'default');

    // Default inherits lastSmoke status when account-state.json has no entry yet
    const seeded = mgr.listAccounts({
      clis: [
        { name: 'copilot', installed: true, lastSmoke: { kind: 'ready_code', label: '可写代码', testedAt: '2026-12-27T10:00:00Z', ok: true } },
        { name: 'cursor', installed: true, lastSmoke: { kind: 'quota_exceeded', label: '额度受限', conclusion: 'quota hit', ok: false } },
        { name: 'kimi', installed: true, lastSmoke: { kind: 'need_login', label: '未登录', conclusion: 'login required', ok: false } },
      ],
    });
    assert.equal(seeded.summary.healthyCount, 1);
    assert.equal(seeded.summary.rateLimitedCount, 1);
    assert.equal(seeded.summary.authRequiredCount, 1);
    assert.equal(seeded.clis.find(g => g.cli === 'copilot').accounts[0].status, 'ready_code');
    assert.equal(seeded.clis.find(g => g.cli === 'cursor').accounts[0].status, 'rate_limited');
    assert.equal(seeded.clis.find(g => g.cli === 'kimi').accounts[0].status, 'auth_required');

    // A usage limit whose pause has run out is no longer shown as limited.
    mgr.recordRunUsage('codex', 'default', { ok: false, rateLimited: true, cooldownMs: 60_000 });
    const tool = [{ name: 'codex', installed: true, localAuth: { detected: true, label: 'x', mtimeMs: 0 } }];
    const codexNow = () => mgr.listAccounts({ clis: tool }).clis.find(g => g.cli === 'codex').accounts[0];
    assert.equal(codexNow().status, 'rate_limited');
    const stFile = path.join(dataDir, 'account-state.json');
    fs.writeFileSync(stFile, fs.readFileSync(stFile, 'utf8').replace(/"cooldownUntil":\s*"[^"]+"/, '"cooldownUntil": "2020-01-01T00:00:00Z"'));
    assert.equal(codexNow().status, 'local_auth');
    assert.equal(codexNow().lastError, '');

    // Add isolated backup account; quotaCommand ignored when allowQuotaCommand=false
    const added = mgr.upsertAccount({
      cli: 'claude',
      id: 'alt2',
      label: '备用号 2',
      mode: 'isolated',
      priority: 5,
      quotaCommand: ['evil'],
    }, { allowQuotaCommand: false, quotaCommand: ['evil'] });
    assert.equal(added.account.hasQuotaCommand, false);
    assert.equal(config.cliAccounts.claude.accounts[0].quotaCommand, undefined);
    assert.ok(saved > 0);

    // Record credits from sign-in
    mgr.recordCredits('claude', 'alt2', 250, '今日已领');
    const altView = mgr.listAccounts().clis.find(g => g.cli === 'claude').accounts.find(a => a.id === 'alt2');
    assert.equal(altView.credits, 250);

    // autoFailover defaults to false: rate limit on default must NOT auto-switch
    const defaultGrp = mgr.listAccounts().clis.find(g => g.cli === 'claude');
    assert.equal(defaultGrp.autoFailover, false);
    const noSwitch = mgr.recordRunUsage('claude', 'default', {
      ok: false,
      rateLimited: true,
      outputText: 'limit hit, resets 11pm',
      cooldownMs: 60_000,
    });
    assert.equal(noSwitch.failoverTo, null);
    assert.equal(config.cliAccounts.claude.activeAccountId, 'default');

    // Explicitly enabling autoFailover switches default -> alt2 on rate limit
    mgr.setAutoFailover('claude', true);
    const usage = mgr.recordRunUsage('claude', 'default', {
      ok: false,
      rateLimited: true,
      outputText: 'limit hit, resets 11pm',
      cooldownMs: 60_000,
    });
    assert.equal(usage.failoverTo, 'alt2');
    assert.equal(config.cliAccounts.claude.activeAccountId, 'alt2');
    assert.ok(audits.some(a => a.event === 'account_failover' && a.from === 'default' && a.to === 'alt2'));

    // Manual switch back & delete alt2 (protecting default)
    mgr.switchAccount('claude', 'default', { source: 'ui' });
    assert.equal(config.cliAccounts.claude.activeAccountId, 'default');
    assert.throws(() => mgr.removeAccount('claude', 'default'));

    saveCliEnv(dataDir, 'claude', { ANTHROPIC_API_KEY: 'alt-secret' }, 'alt2');
    mgr.removeAccount('claude', 'alt2', { wipeHome: true });
    assert.equal(loadCliEnv(dataDir, 'claude', 'alt2').ANTHROPIC_API_KEY, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('changing one account still answers with every tool on this computer', async () => {
  const { FleetRunner } = await import('../worker/runner.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-acct-all-'));
  try {
    const runner = new FleetRunner({ pc: 'pc-a', dataDir: path.join(tmp, 'data'), projects: [] }, { baseDir: tmp, configPath: path.join(tmp, 'worker.json') });
    runner.doctorReport = { clis: ['codex', 'agy'].map(name => ({ name, displayName: name.toUpperCase(), installed: true })) };
    const tools = out => out.accounts.clis.map(c => c.displayName).sort();
    for (const change of [
      () => runner.setMultiAccount(true),
      () => runner.upsertAccount({ cli: 'codex', id: 'second' }),
      () => runner.setAccountAutoFailover('codex', true),
      () => runner.switchAccount('codex', 'second'),
      () => runner.removeAccount('codex', 'second'),
    ]) assert.deepEqual(tools(change()), ['AGY', 'CODEX']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Several accounts per tool is off until it is turned on, and turning it off goes back to the own login', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-multi-'));
  try {
    const config = { pc: 'n', cliAccounts: {} };
    const mgr = createAccountManager({ config, dataDir: tmp, baseDir: tmp });
    const alt = { cli: 'claude', id: 'alt', label: '备用' };
    assert.equal(mgr.listAccounts().multiAccount, false);
    assert.throws(() => mgr.upsertAccount(alt), /多账号/);
    assert.throws(() => mgr.setAutoFailover('claude', true), /多账号/);

    mgr.setMultiAccount(true);
    mgr.upsertAccount(alt);
    mgr.switchAccount('claude', 'alt');
    mgr.setAutoFailover('claude', true);
    assert.equal(mgr.resolveAccount('claude').id, 'alt');

    mgr.setMultiAccount(false);
    const g = mgr.listAccounts().clis[0];
    assert.deepEqual([g.activeAccountId, g.autoFailover, g.accounts.length], ['default', false, 1]);
    assert.equal(mgr.resolveAccount('claude', { preferredAccountId: 'alt' }).id, 'default');
    assert.equal(mgr.recordRunUsage('claude', 'default', { ok: false, rateLimited: true }).failoverTo, null);
    assert.throws(() => mgr.switchAccount('claude', 'alt'), /多账号/);
    // The extra account is kept for when it is turned on again.
    assert.equal(config.cliAccounts.claude.accounts.length, 1);

    // A computer that already had extra accounts before this option existed keeps working.
    const old = createAccountManager({ config: { cliAccounts: { claude: { activeAccountId: 'alt', accounts: [{ id: 'alt' }] } } }, dataDir: tmp, baseDir: tmp });
    assert.equal(old.listAccounts().multiAccount, true);
    assert.equal(old.resolveAccount('claude').id, 'alt');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
