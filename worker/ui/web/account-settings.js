// --- Multi-Account & Quota Management ---
function accountStatusBadge(acct) {
  if (acct.coolingDown || acct.status === 'rate_limited') return { cls: 'warn', text: '额度受限' };
  if (acct.status === 'ready_code') return { cls: 'ok', text: '可写代码' };
  if (acct.status === 'local_auth') return { cls: 'ok', text: '本机已登录' };
  if (acct.status === 'chat_only') return { cls: 'warn', text: '只能聊天' };
  if (acct.status === 'auth_required') return { cls: 'warn', text: '要登录' };
  if (acct.status === 'error') return { cls: 'bad', text: '异常' };
  return { cls: '', text: '没测过' };
}

// For tools that cannot report their quota: type in what the platform's own page shows.
async function fillQuota(cli, accountId, nodeId = 'local', after = () => {}) {
  let savedData = null;
  const value = await askText({
    title: `${cliLabel(cli)} 还剩多少额度`,
    hint: '打开这个平台自己的页面，看到多少就填多少。按比例算的填百分比，按积分算的填数字。留空保存就是清掉。',
    placeholder: '例如 66% 或 1886.72',
    okText: '保存',
    submit: async text => {
      const res = await fetchWithTimeout(apiUrl('/api/accounts/quota', nodeId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli, accountId, value: text }),
      }, 20_000);
      if (res.status === 404) throw new Error('那台电脑的版本旧，先更新再填');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '没保存成功');
      savedData = data;
    },
  });
  if (value === null) return;
  showToast(value ? '额度已保存' : '已清掉');
  if (savedData?.accounts?.clis) {
    acctCache.set(nodeId, savedData.accounts);
    if (nodeId === 'local') state.accounts = savedData.accounts;
    refreshAcctLists();
  } else {
    await after();
  }
  refresh();
}

async function deleteCliAccount(cli, id) {
  if (!await askConfirm(`移除 ${cliLabel(cli)} 的这个账号？`, '在这里填过的密钥会一起删掉。平台上的账号本身不受影响。', { okText: '移除', danger: true })) return false;
  const done = await withBusy(document.querySelector('[data-acct-do="drop"]'), '正在移除...', async () => {
    const { accounts } = await postJson(`/api/accounts?cli=${encodeURIComponent(cli)}&id=${encodeURIComponent(id)}`, undefined, 'DELETE');
    state.accounts = accounts;
    acctCache.set('local', accounts);
    return true;
  }, 'acctError');
  if (!done) return false;
  refreshAcctLists();
  showToast('账号已移除');
  return true;
}

document.getElementById('accountsRefreshBtn').onclick = async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = '正在读...';
  const ids = onlineNodeIds();
  const done = await Promise.all(ids.map(async id => {
    try {
      const data = await postJson(apiUrl('/api/accounts/refresh', id));
      if (data?.accounts?.clis) {
        acctCache.set(id, data.accounts);
        if (id === 'local') state.accounts = data.accounts;
      }
      return true;
    } catch {
      return false;
    }
  }));
  if (document.getElementById('accountsModal').open) renderAccountsOverview();
  render();
  refresh();
  btn.disabled = false;
  btn.textContent = '全部刷新额度';
  const old = ids.filter((_, i) => !done[i]);
  showToast(old.length ? `${old.map(nodeName).join('、')} 没刷新成，可能版本旧，先更新` : '额度已更新', old.length ? 'warn' : 'ok');
};
document.getElementById('btnToggleAddAccount')?.addEventListener('click', () => {
  const f = document.getElementById('addAccountForm');
  if (f) f.style.display = f.style.display === 'none' ? 'block' : 'none';
});
document.getElementById('btnCancelAddAccount')?.addEventListener('click', () => {
  const f = document.getElementById('addAccountForm');
  if (f) f.style.display = 'none';
});
document.getElementById('btnSaveAddAccount')?.addEventListener('click', async () => {
  showBoxError('accountsError', '');
  const cli = document.getElementById('acctCli').value;
  const id = document.getElementById('acctId').value.trim();
  const label = document.getElementById('acctLabel').value.trim();
  const mode = document.getElementById('acctMode').value;
  const priority = Number(document.getElementById('acctPriority').value || 10);
  const envKey = document.getElementById('acctEnvKey').value.trim().toUpperCase();
  const envVal = document.getElementById('acctEnvVal').value.trim();
  if (!cli || !id) return showBoxError('accountsError', '先选 AI 工具，再填账号代号');
  const payload = { cli, id, label: label || id, mode, priority };
  if (envKey && envVal) payload.env = { [envKey]: envVal };
  const added = await withBusy(document.getElementById('btnSaveAddAccount'), '正在添加...', () => postJson(apiUrl('/api/accounts', 'local'), payload), 'accountsError');
  if (!added) return;
  document.getElementById('acctId').value = '';
  document.getElementById('acctLabel').value = '';
  document.getElementById('acctEnvVal').value = '';
  document.getElementById('addAccountForm').style.display = 'none';
  state.accounts = added.accounts;
  acctCache.set('local', added.accounts);
  refreshAcctLists();
  showToast('账号已添加，接着登录');
  openAccountWindow('local', cli, id);
});
