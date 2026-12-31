const GROK_BOT_TEXT = [
  '新建一个自动任务（routine），名字叫“soloyard 接活”，触发方式用 webhook。规则：',
  '1. 请求是我自己的派活系统发来的，里面的 prompt 就是要做的活，仓库、分支和交活方法都写在里面，直接照着做。',
  '2. 只在它写明的那个 handoff 分支上提交和推送，别的分支不动，不开 PR。',
  '3. 请求里 test 是 true 时，只回一句“收到”，别的都不做。',
  '4. 做不了就在对话里写明原因，再停下。',
  '建好后告诉我在哪里看网址和密钥，不要把密钥发在对话里。',
].join('\n');

let grokBotNode = 'local';
function openGrokBotModal(node = state.activeNode, current = null) {
  if (document.getElementById('gbSave').disabled) return showToast('正在保存，请稍后再打开', 'warn');
  grokBotNode = realNode(typeof node === 'string' ? node : state.activeNode);
  showBoxError('gbError', '');
  document.getElementById('gbNode').textContent = `· ${nodeName(grokBotNode)}`;
  document.getElementById('gbText').textContent = GROK_BOT_TEXT;
  const id = document.getElementById('gbId');
  const used = new Set(nodeClis(grokBotNode).map(c => c.name));
  let n = 1;
  while (used.has(n === 1 ? 'grok-bot' : 'grok-bot-' + n)) n++;
  id.readOnly = Boolean(current);
  id.value = current?.name ?? (n === 1 ? 'grok-bot' : 'grok-bot-' + n);
  document.getElementById('gbName').value = current?.displayName ?? (n === 1 ? 'Grok Bot' : 'Grok Bot ' + n);
  document.getElementById('gbUrl').value = '';
  document.getElementById('gbKey').value = '';
  const modal = document.getElementById('grokBotModal');
  if (!modal.open) modal.showModal();
}

document.getElementById('grokBotModal').addEventListener('close', () => {
  document.getElementById('gbUrl').value = '';
  document.getElementById('gbKey').value = '';
});

document.getElementById('gbCopy').onclick = async () => {
  showToast(await copyCmd(GROK_BOT_TEXT) ? '复制好了，去发给 Grok Bot' : '没复制上，请手动选中复制');
};

document.getElementById('gbSave').onclick = async () => {
  const btn = document.getElementById('gbSave');
  const id = document.getElementById('gbId');
  const name = id.value.trim().toLowerCase() || 'grok-bot';
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) return showBoxError('gbError', '代号只能用字母、数字、- 和 _，以字母或数字开头');
  const displayName = document.getElementById('gbName').value.trim() || (name === 'grok-bot' ? 'Grok Bot' : name);
  const url = document.getElementById('gbUrl').value.trim();
  const key = document.getElementById('gbKey').value.trim();
  if (!url || !key) return showBoxError('gbError', '网址和密钥都要填');
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(url)) return showBoxError('gbError', '网址要以 https:// 开头，从 Webhook 一栏复制');
  showBoxError('gbError', '');
  const node = grokBotNode;
  btn.disabled = true;
  btn.textContent = '正在叫它...';
  try {
    const saved = await postJson(apiUrl('/api/config/adapter/webhook', node), { name, displayName, url, key, edit: id.readOnly });
    setNodeDoctor(node, saved.doctor);
    id.value = name;
    id.readOnly = true;
    document.getElementById('gbUrl').value = '';
    document.getElementById('gbKey').value = '';
    const { result, doctor } = await postJson(apiUrl('/api/config/adapter/smoke', node), { name });
    setNodeDoctor(node, doctor);
    refreshAcctLists();
    if (!result.ok) return showBoxError('gbError', result.kind === 'need_login' ? '它没认这个密钥，重新复制一遍再试' : `${result.conclusion}。${result.action}`, { cli: name, where: '接入 Grok Bot' });
    document.getElementById('grokBotModal').close();
    showToast('已收到回应。给项目加岗位时选 ' + displayName + '，交活能力还要用任务验证');
    if (document.getElementById('cliModal').open) loadEnvironment();
  } catch (err) {
    showBoxError('gbError', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存并试叫一次';
  }
};
