// What a task changed, line by line, with a place to say what is wrong at that line.
const changeNotes = new Map(); // `repo#task` -> [{ file, line, text, code }]

function changesHtml(t, data) {
  const notes = changeNotes.get(`${t.repo}#${t.id}`) ?? [];
  if (!data.files.length) return '<div class="hint">没找到这个任务的改动，可能还没交上来，或者只写了说明</div>';
  const kinds = { added: '新文件', deleted: '删掉了', renamed: '改了名' };
  const noteHtml = n => `<div class="chg-note" data-no-i18n>${esc(n.text)} <button type="button" class="link-btn" data-chg-drop="${notes.indexOf(n)}" aria-label="去掉这条意见">✕</button></div>`;
  return `<div class="hint">${data.merged ? '' : '还没合进项目。'}点一行可以写意见，写完一起打回。${data.rounds > 1 ? `做过 ${data.rounds} 轮，这是最新的一轮。` : ''}</div>` +
    data.files.map((f, i) => `<details class="chg-file" ${data.files.length <= 3 || notes.some(n => n.file === f.path) ? 'open' : ''}>
      <summary><b data-no-i18n>${esc(f.path)}</b> ${kinds[f.kind] ? `<span class="pill">${kinds[f.kind]}</span>` : ''} <span class="hint" data-no-i18n>+${f.added} −${f.removed}</span></summary>
      ${f.binary ? '<div class="hint">图片或其他不能逐行看的文件</div>' : `<div class="chg-lines">${f.lines.map((l, j) => (l.t === '@' ? '<div class="chg-gap">⋯</div>'
        : `<button type="button" class="chg-line ${l.t === '+' ? 'add' : l.t === '-' ? 'del' : ''}" data-chg="${i},${j}" data-no-i18n><span class="chg-no">${l.n}</span><span>${l.t === ' ' ? '&nbsp;' : esc(l.t)}</span><code>${esc(l.s)}</code></button>` +
          notes.filter(n => n.file === f.path && n.line === l.n && n.t === l.t).map(noteHtml).join(''))).join('')}</div>`}
      ${f.cut ? '<div class="hint">太长了，只显示前面一部分</div>' : ''}</details>`).join('') +
    (data.more ? `<div class="hint">还有 ${data.more} 个文件没显示</div>` : '') +
    (notes.length ? `<div class="review-actions" style="margin-top:8px;"><button type="button" class="primary" data-chg-send="1">按这 ${notes.length} 条意见打回返工</button></div>` : '');
}

async function showChanges(t, box, { fresh = false } = {}) {
  const key = `${t.repo}#${t.id}`;
  const cacheKey = `${key}:${t.status || ''}:${t.claim?.sha || ''}:${(t.note || '').length}`;
  // Prefer local Hub mirror whenever this machine configures the repo (avoids 500KB internet relay transfers).
  const hasLocalRepo = (state.localConfig?.projects ?? []).some(p => p.repo === t.repo);
  const targetNode = hasLocalRepo ? 'local' : taskNode(t);

  const renderWithData = data => {
    const draw = () => { box.innerHTML = changesHtml(t, data); };
    draw();
    box.onclick = async e => {
      const drop = e.target.closest('[data-chg-drop]');
      const line = e.target.closest('[data-chg]');
      const send = e.target.closest('[data-chg-send]');
      const notes = changeNotes.get(key) ?? [];
      if (drop) {
        changeNotes.set(key, notes.filter((_, i) => i !== Number(drop.dataset.chgDrop)));
        draw();
      } else if (line) {
        const [i, j] = line.dataset.chg.split(',').map(Number);
        const f = data.files[i];
        const l = f.lines[j];
        const text = await askText({ title: '这里要怎么改', hint: `${f.path} 第 ${l.n} 行`, okText: '记下' });
        if (!text) return;
        changeNotes.set(key, [...notes, { file: f.path, line: l.n, t: l.t, text: text.slice(0, 300) }]);
        const scroll = [...box.querySelectorAll('.chg-lines')].map(x => x.scrollLeft);
        const open = [...box.querySelectorAll('details')].map(x => x.open);
        draw();
        box.querySelectorAll('details').forEach((x, k) => { x.open = open[k]; });
        box.querySelectorAll('.chg-lines').forEach((x, k) => { x.scrollLeft = scroll[k] ?? 0; });
      } else if (send) {
        if (!['review', 'blocked'].includes(t.status)) return showToast('这个任务已经验收过了，要改就另派一个任务', 'warn');
        const general = document.getElementById('rvNote')?.value.trim() ?? '';
        const note = (general ? `${general}；` : '') + notes.map((n, i) => `${i + 1}. ${n.file} 第 ${n.line} 行${n.t === '-' ? '（删掉的）' : ''}：${n.text}`).join('；');
        // Line remarks stay where they are on failure; only the general box is filled back.
        if (await submitReview(t, { verdict: 'redo', note }, { rvNote: general })) changeNotes.delete(key);
      }
    };
  };

  if (!fresh && changesCache.has(cacheKey)) {
    renderWithData(changesCache.get(cacheKey));
    return;
  }

  box.innerHTML = '<div class="hint">正在读取改动...</div>';
  let data;
  try {
    const qs = new URLSearchParams({
      repo: t.repo,
      task: String(t.id),
      ...(t.status ? { status: t.status } : {}),
      ...(fresh ? { fresh: '1' } : {}),
    });
    const res = await fetchWithTimeout(apiUrl(`/api/tasks/changes?${qs}`, targetNode), {}, 18_000);
    data = await res.json();
    if (!res.ok) throw new Error(data.error || '没读到改动');
    lruSet(changesCache, cacheKey, data, 40);
  } catch (err) {
    box.innerHTML = `<div class="hint">${esc(err.message)} <button type="button" class="sm" data-chg-retry>再试一次</button></div>`;
    box.querySelector('[data-chg-retry]')?.addEventListener('click', () => showChanges(t, box, { fresh: true }));
    return;
  }
  renderWithData(data);
}
