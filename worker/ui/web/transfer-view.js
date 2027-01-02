// --- Moving projects: export, import, another computer, remove ---
async function downloadProjects(nodeId, repos = []) {
  const file = await fetch(apiUrl(`/api/projects/export${repos.length ? `?${repos.map(x => `repo=${encodeURIComponent(x)}`).join('&')}` : ''}`, nodeId))
    .then(async res => {
      const data = await res.json().catch(() => ({}));
      if (res.status === 404) throw new Error(`${nodeName(nodeId)} 的版本旧，先更新再导出`);
      if (!res.ok) throw new Error(data.error || '没导出成功');
      return data;
    });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
  const what = file.projects.length === 1 ? (file.projects[0].displayName || file.projects[0].repo.split('/').pop()) : `${file.projects.length}个项目`;
  a.download = `${what}-${nodeName(nodeId)}-${file.exportedAt.slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  showToast(`已下载 ${a.download}`);
}

async function removeProjectFlow(repo, nodeId) {
  if (!repo) return;
  const all = nodesWith(repo);
  const done = await openAsk({
    title: `移除「${projectDisplayLabel(repo)}」？`,
    okText: '移除',
    danger: true,
    html: `<p>以后不再接这个项目的任务。项目的代码和任务表都不动。</p>` +
      (all.length > 1 ? `<label class="check-line"><input type="radio" name="scope" value="one" checked /> 只从 ${esc(nodeName(nodeId))} 移除</label>` +
        `<label class="check-line"><input type="radio" name="scope" value="all" /> 从全部 ${all.length} 台电脑移除（${esc(all.map(nodeName).join('、'))}）</label>` : '') +
      `<label class="check-line"><input type="checkbox" name="backup" checked /> 先下载一份设置，以后能导回来</label>` +
      `<label class="check-line"><input type="checkbox" name="clean" /> 顺便删掉电脑上的代码副本，腾出空间</label>`,
    onOk: async dlg => {
      const targets = dlg.querySelector('[name=scope]:checked')?.value === 'all' ? all : [nodeId];
      const clean = dlg.querySelector('[name=clean]').checked;
      if (dlg.querySelector('[name=backup]').checked) for (const id of targets) await downloadProjects(id, [repo]);
      const failed = [];
      let freed = 0;
      let note = '';
      const outcomes = await Promise.all(targets.map(async id => {
        try {
          const out = await postJson(apiUrl(`/api/config/project?repo=${encodeURIComponent(repo)}${clean ? '&clean=1' : ''}`, id), {}, 'DELETE');
          return { id, ok: true, out };
        } catch (err) {
          return { id, ok: false, err };
        }
      }));
      for (const item of outcomes) {
        if (item.ok) {
          freed += item.out.freedMb ?? 0;
          note ||= item.out.note ?? '';
        } else {
          failed.push(`${nodeName(item.id)}：${item.err.message}`);
        }
      }
      const removedIds = new Set(outcomes.filter(x => x.ok).map(x => x.id));
      const dropRepo = list => (Array.isArray(list) ? list.filter(p => p.repo !== repo) : list);
      if (removedIds.has('local') && state.localConfig) state.localConfig = { ...state.localConfig, projects: dropRepo(state.localConfig.projects) };
      if (removedIds.has(state.activeNode) && state.config) state.config = { ...state.config, projects: dropRepo(state.config.projects) };
      if (state.fleet?.nodes?.length) {
        for (const n of state.fleet.nodes) {
          if (removedIds.has(n.isLocal ? 'local' : n.id)) n.projects = dropRepo(n.projects);
        }
      }
      render();
      if (failed.length) { refresh({ fresh: true }); throw new Error(`没有全部移除。${failed.join('；')}`); }
      return { freed, note };
    },
  });
  if (!done) return;
  document.getElementById('projectModal').close();
  showToast(`已移除${done.freed ? `，腾出 ${done.freed} MB` : ''}${done.note ? `。${done.note}` : ''}`, done.note ? 'warn' : 'ok');
  refresh({ fresh: true });
}

const nodeOptions = (ids, sel) => ids.map(id => `<option value="${esc(id)}" ${id === sel ? 'selected' : ''}>${esc(nodeName(id))}</option>`).join('');
const isNodeOnline = id => id === 'local' || Boolean((state.fleet?.nodes ?? []).find(n => n.id === id)?.online);
const onlineNodeIds = () => ['local', ...(state.localConfig?.peers ?? []).map(p => p.id)].filter(isNodeOnline);

// Roles of a project with the tool each would use on the receiving computer.
function transferRolesHtml(project, clis) {
  const setup = project.setupCommand ? `<div class="hint">开工前会运行：<code>${esc(project.setupCommand)}</code></div>` : '';
  if (!project.roles.length) return `${setup}<div class="hint">没有岗位，只看进度</div>`;
  return setup + project.roles.map(role => {
    if (role.taken) return `<div class="tf-role"><b>${esc(role.id)}</b><span class="hint">那边已有同名岗位，用那边的设置</span></div>`;
    return `<div class="tf-role"><b>${esc(role.id)}</b>` +
      `<select data-tf-repo="${esc(project.repo)}" data-tf-role="${esc(role.id)}" aria-label="${esc(role.id)} 用哪个 AI">` +
      (role.hasCli ? '' : `<option value="?">没有 ${esc(cliLabel(role.cli))}，请选一个</option>`) +
      clis.map(c => `<option value="${esc(c.name)}" ${role.hasCli && c.name === role.cli ? 'selected' : ''}>${esc(c.displayName)}</option>`).join('') +
      '<option value="">先不要这个岗位</option></select>' +
      (role.testCommand ? `<span class="hint">做完会运行：<code>${esc(role.testCommand)}</code></span>` : '') +
      (role.promptExtra ? `<details class="hint"><summary>会额外告诉 AI 的话</summary>${esc(role.promptExtra)}</details>` : '') + '</div>';
  }).join('');
}

function pickedTools(root, repo) {
  const tools = {};
  for (const sel of root.querySelectorAll('[data-tf-role]')) {
    if (sel.dataset.tfRepo !== repo) continue;
    if (sel.value === '?') { sel.focus(); throw new Error(`先给岗位“${sel.dataset.tfRole}”选一个 AI 工具`); }
    tools[sel.dataset.tfRole] = sel.value;
  }
  return tools;
}

let transferSeq = 0;
function openTransferModal(tab = 'move', { repo = '', from = '' } = {}) {
  const canMove = hasPeers() && isLocalExecutiveNode();
  if (tab === 'move' && !canMove) tab = 'export';
  const modal = document.getElementById('transferModal');
  document.querySelectorAll('[data-tf-tab]').forEach(b => {
    b.classList.toggle('active', b.dataset.tfTab === tab);
    b.style.display = b.dataset.tfTab === 'move' && !canMove ? 'none' : '';
    b.onclick = () => openTransferModal(b.dataset.tfTab);
  });
  showBoxError('tfError', '');
  const here = state.activeNode === 'ALL' ? 'local' : state.activeNode;
  const body = document.getElementById('tfBody');
  const go = document.getElementById('tfGo');
  go.disabled = false;
  if (tab === 'move') renderMoveTab(body, go, repo, from);
  else if (tab === 'export') renderExportTab(body, go, here);
  else renderImportTab(body, go, here);
  if (!modal.open) modal.showModal();
}

async function runTransfer(go, label, work) {
  showBoxError('tfError', '');
  go.disabled = true;
  go.textContent = '请稍等...';
  try { await work(); } catch (err) { showBoxError('tfError', err.message); } finally { go.disabled = false; go.textContent = label; }
}

function renderMoveTab(body, go, repo, from) {
  const projects = fleetProjects();
  go.textContent = '开始搬';
  if (!projects.length) { body.innerHTML = '<div class="hint">还没有项目</div>'; go.disabled = true; return; }
  repo = projects.some(p => p.repo === repo) ? repo : projects[0].repo;
  const sources = nodesWith(repo);
  from = sources.includes(from) ? from : sources.find(id => nodeProject(id, repo)?.roles?.length) ?? sources[0];
  const targets = onlineNodeIds().filter(id => id !== from);
  body.innerHTML = `<p class="hint">把一个项目的岗位交给另一台电脑来做。先在新电脑上加好、确认能读到，再从原来的电脑移走；中间出错，原来的设置不会丢。</p>` +
    `<div class="field"><label for="tfRepo">项目</label><select id="tfRepo">${projects.map(p => `<option value="${esc(p.repo)}" ${p.repo === repo ? 'selected' : ''}>${esc(p.displayName || p.repo)}</option>`).join('')}</select></div>` +
    `<div class="two-cols"><div class="field"><label for="tfFrom">从哪台</label><select id="tfFrom">${nodeOptions(sources, from)}</select></div>` +
    `<div class="field"><label for="tfTo">搬到哪台</label><select id="tfTo">${nodeOptions(targets, targets.find(id => id !== 'local') ?? targets[0])}</select></div></div>` +
    `<div id="tfPreview"></div>`;
  body.querySelector('#tfRepo').onchange = e => renderMoveTab(body, go, e.target.value, '');
  body.querySelector('#tfFrom').onchange = e => renderMoveTab(body, go, repo, e.target.value);
  const box = body.querySelector('#tfPreview');
  const input = () => ({ repo, from, to: body.querySelector('#tfTo').value });
  const preview = async () => {
    const seq = ++transferSeq;
    go.disabled = true;
    showBoxError('tfError', '');
    if (!targets.length) { box.innerHTML = '<div class="banner"><div>没有别的在线电脑可以搬过去</div></div>'; return; }
    if (!isNodeOnline(from)) { box.innerHTML = `<div class="banner"><div>${esc(nodeName(from))} 不在线，读不到它的设置。等它上线再搬；有导出过的文件，也可以用“导入”。</div></div>`; return; }
    box.innerHTML = '<div class="hint">正在检查两台电脑...</div>';
    try {
      const d = await postJson('/api/projects/move', { ...input(), dryRun: true });
      if (seq !== transferSeq) return;
      box.innerHTML = (d.running.length ? `<div class="banner"><div>${esc(d.from)} 正在做 #${d.running.join('、#')}，等做完才能搬</div></div>` : '') +
        (d.project.exists ? `<div class="hint">${esc(d.to)} 已经接了这个项目，会把岗位并过去。</div>` : '') +
        transferRolesHtml(d.project, d.clis) +
        `<label class="check-line"><input type="checkbox" id="tfKeep" /> ${esc(d.from)} 留着看进度，但不再干活</label>`;
      go.disabled = d.running.length > 0;
    } catch (err) {
      if (seq === transferSeq) { box.innerHTML = ''; showBoxError('tfError', err.message); }
    }
  };
  body.querySelector('#tfTo').onchange = preview;
  go.onclick = () => runTransfer(go, '开始搬', async () => {
    const out = await postJson('/api/projects/move', { ...input(), tools: pickedTools(box, repo), keepWatching: body.querySelector('#tfKeep').checked, dryRun: false });
    document.getElementById('transferModal').close();
    showToast(`「${projectDisplayLabel(repo)}」已搬到 ${out.to}`);
    refresh({ fresh: true });
  });
  preview();
}

function renderExportTab(body, go, node) {
  const list = node === 'local' ? (state.localConfig?.projects ?? []) : ((state.fleet?.nodes ?? []).find(n => n.id === node)?.projects ?? state.config?.projects ?? []);
  go.textContent = '下载文件';
  go.disabled = !list.length;
  body.innerHTML = `<p class="hint">把项目设置存成一个文件，换电脑、重装系统或备份时用。文件里没有密码和密钥，新电脑上要重新登录 AI 工具（用 GitHub 的话它也要登录）。</p>` +
    (hasPeers() ? `<div class="field"><label for="tfNode">哪台电脑的设置</label><select id="tfNode">${nodeOptions(onlineNodeIds(), node)}</select></div>` : '') +
    (list.length ? list.map(p => `<label class="check-line"><input type="checkbox" value="${esc(p.repo)}" checked /> ${esc(p.displayName || p.repo)} <span class="hint">${(p.roles ?? []).length ? `${p.roles.length} 个岗位` : '只看进度'}</span></label>`).join('') : '<div class="hint">这台电脑没有接项目</div>');
  const sel = body.querySelector('#tfNode');
  if (sel) sel.onchange = () => renderExportTab(body, go, sel.value);
  go.onclick = () => runTransfer(go, '下载文件', async () => {
    const repos = [...body.querySelectorAll('input[type=checkbox]:checked')].map(el => el.value);
    if (!repos.length) throw new Error('先勾选要导出的项目');
    await downloadProjects(node, repos);
  });
}

function renderImportTab(body, go, node) {
  go.textContent = '导入选中的项目';
  go.disabled = true;
  body.innerHTML = `<p class="hint">选一个导出过的文件，先看清楚里面有什么，再决定导入哪些。</p>` +
    (hasPeers() ? `<div class="field"><label for="tfNode">导入到哪台电脑</label><select id="tfNode">${nodeOptions(onlineNodeIds(), node)}</select></div>` : '') +
    `<div class="field"><label for="tfFile">项目文件</label><input type="file" id="tfFile" accept=".json,application/json" /></div>` +
    (node === 'local' ? `<details><summary>没有文件，从旧版的接活设置导入</summary><div class="field" style="margin:8px 0 0;"><label for="tfDir">旧设置在哪个文件夹</label><div style="display:flex;gap:8px;"><input id="tfDir" placeholder="例如 /home/user/agent-poll" /><button type="button" id="tfDirGo">读取</button></div><div class="hint">只读，不会改旧的设置。</div></div></details>` : '') +
    `<div id="tfPreview"></div>`;
  const sel = body.querySelector('#tfNode');
  if (sel) sel.onchange = () => renderImportTab(body, go, sel.value);
  const box = body.querySelector('#tfPreview');
  let source = null;
  const preview = async src => {
    showBoxError('tfError', '');
    go.disabled = true;
    box.innerHTML = '<div class="hint">正在读取...</div>';
    try {
      const d = await postJson(apiUrl('/api/projects/import', node), { ...src, dryRun: true });
      source = src;
      box.innerHTML = (d.warnings ?? []).map(w => `<div class="banner warn">${esc(w)}</div>`).join('') +
        d.projects.map(p => `<div class="tf-project"><label class="check-line"><input type="checkbox" data-tf-pick="${esc(p.repo)}" ${p.exists ? '' : 'checked'} /> <b>${esc(p.displayName || p.repo)}</b> <span class="hint">${esc(p.repo)}</span></label>` +
        (p.exists ? '<div class="hint" style="color:var(--warn);">这台电脑已经接了它；勾上就会用文件里的设置换掉现在的</div>' : '') +
        transferRolesHtml({ ...p, roles: p.roles.map(x => ({ ...x, taken: false })) }, d.clis) +
        (p.setupCommand || p.roles.some(x => x.testCommand) ? `<label class="check-line"><input type="checkbox" data-tf-commands="${esc(p.repo)}" /> 上面的命令我认得，可以在这台电脑上自动运行<span class="hint">（不勾就不导入命令，别的照常）</span></label>` : '') + '</div>').join('');
      go.disabled = false;
    } catch (err) {
      box.innerHTML = '';
      showBoxError('tfError', err.message === 'Not found' ? `${nodeName(node)} 的版本旧，先更新再导入` : err.message);
    }
  };
  body.querySelector('#tfFile').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 200 * 1024) return showBoxError('tfError', '文件太大，不像是导出的项目文件');
    preview({ file: await f.text() });
  };
  body.querySelector('#tfDirGo')?.addEventListener('click', () => {
    const dir = body.querySelector('#tfDir').value.trim();
    if (dir) preview({ pollDir: dir });
  });
  go.onclick = () => runTransfer(go, '导入选中的项目', async () => {
    const picks = [...box.querySelectorAll('[data-tf-pick]:checked')].map(el => ({ repo: el.dataset.tfPick, tools: pickedTools(box, el.dataset.tfPick), commands: Boolean([...box.querySelectorAll('[data-tf-commands]')].find(c => c.dataset.tfCommands === el.dataset.tfPick)?.checked) }));
    if (!picks.length) throw new Error('先勾选要导入的项目');
    const out = await postJson(apiUrl('/api/projects/import', node), { ...source, projects: picks, dryRun: false });
    refresh({ fresh: true });
    const bad = out.results.filter(x => !x.ok);
    if (bad.length) throw new Error(`${out.results.length - bad.length} 个导入好了，${bad.length} 个没成功：${bad.map(x => `${projectDisplayLabel(x.repo)}（${x.error}）`).join('；')}`);
    document.getElementById('transferModal').close();
    const warn = out.results.filter(x => x.warning);
    showToast(warn.length ? `导入好了，但有项目还读不到：${warn[0].warning}` : `${out.results.length} 个项目导入好了`, warn.length ? 'warn' : 'ok');
  });
}
