const $ = (id) => document.getElementById(id);
const state = {
  repo: null, status: null, selected: null, // { path, staged } | { commit }
  collapsed: new Set(), busy: false, fetchTimer: null, lastFetch: null, fetchMinutes: 5,
  branches: [], graph: [], histMode: 'message', lastHeadKey: '',
};

// ---------- Helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const highlight = (text, term) => term ? esc(text).replace(new RegExp(escRe(esc(term)), 'ig'), m => `<mark>${m}</mark>`) : esc(text);
let toastTimer;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast ' + kind;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), kind === 'error' ? 8000 : 3000);
}
const cleanErr = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
async function run(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; }
  catch (e) { toast(cleanErr(e), 'error'); throw e; }
}
const baseName = (p) => p.split('/').pop();
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const PALETTE = ['#7c6cff', '#22c3e6', '#3ecf8e', '#f2b84b', '#ff5d6c', '#e879f9', '#5aa9ff', '#fb923c', '#a3e635', '#f472b6'];
function colorFor(name) { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; }
const initials = (n) => n.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';

const ICON_FOLDER = `<svg viewBox="0 0 16 16"><path fill="#7c6cff" d="M1.75 2.5h4.1c.4 0 .78.16 1.06.44l.9.9c.14.14.33.22.53.22h5.91c.97 0 1.75.78 1.75 1.75v6.44c0 .97-.78 1.75-1.75 1.75H1.75C.78 14 0 13.22 0 12.25v-8C0 3.28.78 2.5 1.75 2.5Z" opacity=".9"/></svg>`;
const ICON_FILE = `<svg viewBox="0 0 16 16"><path fill="none" stroke="#8a93a6" stroke-width="1.2" d="M3.5 1.5h6l3 3v9.25c0 .41-.34.75-.75.75h-8.5a.75.75 0 0 1-.75-.75V2.25c0-.41.34-.75.75-.75Z"/><path fill="none" stroke="#8a93a6" stroke-width="1.2" d="M9.5 1.5v3h3"/></svg>`;
const ICON_BRANCH = `<svg viewBox="0 0 16 16"><path d="M9.5 3.25a2.25 2.25 0 1 1 3 2.12V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.13a2.25 2.25 0 1 1-1.5 0V5.37a2.25 2.25 0 1 1 1.5 0v1.84A2.5 2.5 0 0 1 6 7h4a1 1 0 0 0 1-1v-.63a2.25 2.25 0 0 1-1.5-2.12ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM3.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"/></svg>`;
const ICON_CLOUD = `<svg viewBox="0 0 16 16"><path d="M4.5 13A4.5 4.5 0 0 1 4 4.03a5 5 0 0 1 9.5 1.7A3.5 3.5 0 0 1 12.5 13Zm0-1.5h8a2 2 0 0 0 .3-3.98.75.75 0 0 1-.63-.86A3.5 3.5 0 0 0 5.4 5.2a.75.75 0 0 1-.7.5h-.2a3 3 0 0 0 0 5.8Z"/></svg>`;

// ---------- Repository ----------
async function openRepo(dir) {
  const top = await run(() => window.api.openRepo(dir));
  state.repo = top; state.statusJson = ''; state.selected = null; state.collapsed.clear(); state.lastHeadKey = '';
  $('repoName').textContent = top.split(/[\\/]/).pop();
  $('repoName').title = top;
  $('histSearch').value = ''; $('branchFilter').value = '';
  showEmpty('No file selected');
  await refresh();
  refreshRefs();
  startAutoFetch();
  autoFetch();
}

async function refresh() {
  if (!state.repo) return;
  // Nie zwei git status gleichzeitig (große Unity-Repos brauchen dafür teils Sekunden)
  if (state.refreshing) { state.refreshAgain = true; return; }
  state.refreshing = true;
  try { await refreshInner(); } finally {
    state.refreshing = false;
    if (state.refreshAgain) { state.refreshAgain = false; refresh(); }
  }
}
async function refreshInner() {
  let st;
  try { st = await window.api.status(state.repo); }
  catch (e) { toast(cleanErr(e), 'error'); return; }
  const json = JSON.stringify(st);
  state.status = st;
  if (json !== state.statusJson) { state.statusJson = json; renderStatus(); }
  else { updateSync(); const sel = state.selected; if (sel && sel.path) showDiff(sel.path, sel.staged, true); }
  // Branch/Graph nur neu laden, wenn sich HEAD-Status ändert
  const s = state.status, key = `${s.branch}|${s.ahead}|${s.behind}|${s.upstream}`;
  if (key !== state.lastHeadKey) { state.lastHeadKey = key; refreshRefs(); }
}
async function refreshRefs() {
  if (!state.repo || state.refsLoading) return;
  state.refsLoading = true;
  try { await refreshRefsInner(); } finally { state.refsLoading = false; }
}
async function refreshRefsInner() {
  const [branches, graph] = await Promise.all([
    window.api.branchList(state.repo).catch(() => []),
    window.api.graph(state.repo, 800).catch(() => []),
  ]);
  state.branches = branches; state.graph = graph;
  renderBranches();
  if (!$('histSearch').value.trim()) renderGraph();
}

const unstagedFiles = () => state.status.files.filter(f => f.x === '?' || (f.y !== ' ' && f.y !== '?'));
const stagedFiles = () => state.status.files.filter(f => f.x !== ' ' && f.x !== '?');

function renderStatus() {
  const s = state.status;
  $('branchName').textContent = s.branch || '–';
  $('commitBranch').textContent = s.branch || '–';
  const uns = unstagedFiles(), stg = stagedFiles();
  const fu = filterFiles(uns, $('unstagedFilter').value), fs = filterFiles(stg, $('stagedFilter').value);
  bumpCount($('unstagedCount'), fu.length === uns.length ? uns.length : `${fu.length}/${uns.length}`);
  bumpCount($('stagedCount'), fs.length === stg.length ? stg.length : `${fs.length}/${stg.length}`);
  renderTree($('unstagedTree'), fu, false, !!$('unstagedFilter').value.trim());
  renderTree($('stagedTree'), fs, true, !!$('stagedFilter').value.trim());
  updateCommitBtn();
  updateSync();
  const sel = state.selected;
  if (sel && sel.path) {
    const list = sel.staged ? stg : uns;
    if (!list.some(f => f.path === sel.path)) { state.selected = null; showEmpty('No file selected'); }
    else showDiff(sel.path, sel.staged, true);
  }
}

// ---------- Folder tree ----------
function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [] });
      node = node.dirs.get(parts[i]);
    }
    node.files.push(f);
  }
  return root;
}
const collectFiles = (node) => [...node.files, ...[...node.dirs.values()].flatMap(collectFiles)];

// Filter: Leerzeichen, _ - . werden ignoriert ("holder enemies" findet "Holder_Enemies")
const normQ = (s) => s.toLowerCase().replace(/[\s_\-.]/g, '');
function filterFiles(files, q) {
  const words = q.trim().split(/\s*,\s*|\s{2,}/).map(normQ).filter(Boolean);
  if (!words.length) return files;
  return files.filter(f => { const p = normQ(f.path); return words.some(w => p.includes(w)); });
}
function bumpCount(el, v) {
  if (el.textContent === String(v)) return;
  el.textContent = v; el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
}
['unstagedFilter', 'stagedFilter'].forEach(id => {
  $(id).oninput = () => state.status && renderStatus();
  $(id).onkeydown = (e) => { if (e.key === 'Escape') { $(id).value = ''; state.status && renderStatus(); } };
});

function renderTree(el, files, staged, filtering) {
  const scroll = el.scrollTop;
  el.innerHTML = '';
  if (!files.length) {
    el.innerHTML = `<div class="tree-empty">${filtering ? 'No matching files' : staged ? 'Nothing staged yet' : 'Working tree clean ✓'}</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  const stageBtn = (title) => `<button class="stage-btn ${staged ? 'unstage' : ''}" title="${title}">${staged ? '−' : '+'}</button>`;
  const discardBtn = (title) => staged ? '' : `<button class="discard-btn" title="${title}">⟲</button>`;

  const walk = (node, prefix, depth) => {
    for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const full = prefix + name;
      const key = (staged ? 'S:' : 'U:') + full;
      const closed = !filtering && state.collapsed.has(key);
      const inside = collectFiles(child);
      const row = document.createElement('div');
      row.className = 'row folder';
      row.style.paddingLeft = (6 + depth * 16) + 'px';
      row.title = full + '/';
      row.innerHTML = `<span class="twist ${closed ? 'closed' : ''}">▼</span>
        ${stageBtn(staged ? 'Unstage folder' : 'Stage folder')}
        <span class="ficon">${ICON_FOLDER}</span><span class="name">${esc(name)}</span>
        <span class="fcount">${inside.length}</span>${discardBtn('Discard folder changes')}`;
      row._ctx = { folder: full, files: inside, staged };
      row.onclick = () => { closed ? state.collapsed.delete(key) : state.collapsed.add(key); renderStatus(); };
      row.querySelector('.stage-btn').onclick = (e) => { e.stopPropagation(); toggleStage(inside.map(f => f.path), staged); };
      if (!staged) row.querySelector('.discard-btn').onclick = (e) => { e.stopPropagation(); discard(inside); };
      frag.appendChild(row);
      if (!closed) walk(child, full + '/', depth + 1);
    }
    for (const f of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) {
      const code = staged ? f.x : (f.x === '?' ? 'U' : f.y);
      const row = document.createElement('div');
      const sel = state.selected && state.selected.path === f.path && state.selected.staged === staged;
      row.className = 'row' + (sel ? ' selected' : '');
      row.style.paddingLeft = (6 + depth * 16) + 'px';
      row.title = f.orig ? `${f.orig} → ${f.path}` : f.path;
      row.innerHTML = `<span class="twist"></span>${stageBtn(staged ? 'Unstage' : 'Stage')}
        <span class="ficon">${ICON_FILE}</span><span class="name">${esc(baseName(f.path))}</span>
        <span class="st ${code}">${code}</span>${discardBtn('Discard changes')}`;
      row._ctx = { file: f, staged };
      row.onclick = () => { state.selected = { path: f.path, staged }; renderStatus(); showDiff(f.path, staged); };
      row.ondblclick = () => toggleStage([f.path], staged);
      row.querySelector('.stage-btn').onclick = (e) => { e.stopPropagation(); toggleStage([f.path], staged); };
      if (!staged) row.querySelector('.discard-btn').onclick = (e) => { e.stopPropagation(); discard([f]); };
      frag.appendChild(row);
    }
  };
  walk(buildTree(files), '', 0);
  el.appendChild(frag);
  el.scrollTop = scroll;
}

// Optimistisch: Dateien springen sofort in die andere Liste, Git läuft im Hintergrund hinterher
async function toggleStage(paths, staged) {
  const set = new Set(paths);
  if (state.status) {
    state.status = { ...state.status, files: state.status.files.map(f => {
      if (!set.has(f.path)) return f;
      if (!staged) return { ...f, x: f.x === '?' ? 'A' : (f.y !== ' ' ? f.y : f.x), y: ' ' };
      return { ...f, x: f.x === 'A' ? '?' : ' ', y: f.x === 'A' ? '?' : (f.x !== ' ' ? f.x : f.y) };
    }) };
    if (state.selected && set.has(state.selected.path)) state.selected = { ...state.selected, staged: !staged };
    state.statusJson = '';
    renderStatus();
  }
  sfx(staged ? 'unstage' : 'stage');
  try { await (staged ? window.api.unstage(state.repo, paths) : window.api.stage(state.repo, paths)); }
  catch (e) { toast(cleanErr(e), 'error'); sfx('error'); }
  refresh();
}async function discard(files) {
  const paths = files.map(f => f.path), untracked = files.filter(f => f.x === '?').map(f => f.path);
  try { if (await run(() => window.api.discard(state.repo, paths, untracked))) refresh(); } catch {}
}

// ---------- Viewer ----------
function showEmpty(text) { $('contentHead').textContent = text; $('contentBody').innerHTML = ''; }

function renderPatch(text, untracked) {
  let oldN = 0, newN = 0, inHeader = !untracked, html = '<div class="diff">';
  const line = (cls, a, b, t) => `<div class="dl ${cls}"><span class="ln">${a}</span><span class="ln">${b}</span><span class="tx">${esc(t)}</span></div>`;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) {
      const m = l.match(/ b\/(.*)$/);
      html += `<div class="fhead">${esc(m ? m[1] : l)}</div>`;
      inHeader = true; continue;
    }
    if (l.startsWith('Binary files')) { html += line('hunk', '', '', l); continue; }
    if (inHeader && !l.startsWith('@@')) continue;
    if (l.startsWith('@@')) {
      inHeader = false;
      const m = l.match(/-(\d+)(?:,\d+)? \+(\d+)/);
      if (m) { oldN = +m[1]; newN = +m[2]; } else { oldN = 0; newN = 1; }
      html += line('hunk', '', '', l);
    } else if (l.startsWith('+')) html += line('add', '', newN++, l);
    else if (l.startsWith('-')) html += line('del', oldN++, '', l);
    else if (l.startsWith('\\')) html += line('', '', '', l);
    else if (l !== '' || oldN) html += line('', oldN++, newN++, l);
  }
  return html + '</div>';
}

// Große Diffs (z. B. Unity-Szenen) nur stückweise laden; Polling lädt nur neu, wenn sich die Datei geändert hat
const DIFF_STEP = 3000;
const diffView = { key: '', sig: '', limit: DIFF_STEP, req: 0 };
async function showDiff(path, staged, silent) {
  const f = state.status.files.find(x => x.path === path);
  const untracked = f && f.x === '?';
  const key = `${staged ? 'S' : 'U'}:${path}`;
  if (key !== diffView.key) { diffView.key = key; diffView.limit = DIFF_STEP; diffView.sig = ''; }
  let sig = '';
  try { sig = await window.api.fileSig(state.repo, path, staged); } catch {}
  if (silent && sig && sig === diffView.sig) return; // nichts geändert → nichts neu rendern
  const req = ++diffView.req;
  if (!silent) { $('contentHead').textContent = `${path}  ·  loading…`; }
  let res;
  try { res = await window.api.diff(state.repo, path, staged, untracked, diffView.limit); }
  catch (e) { if (!silent) toast(cleanErr(e), 'error'); return; }
  if (req !== diffView.req || !state.selected || state.selected.path !== path) return; // veraltete Antwort
  diffView.sig = sig;
  $('contentHead').textContent = `${path}  ·  ${staged ? 'staged' : 'unstaged'}`;
  const body = $('contentBody');
  if (res.note) { body.innerHTML = `<div class="empty"><p>${esc(res.note)}</p><button class="btn" id="openExt">Open file</button></div>`; $('openExt').onclick = () => window.api.openFile(state.repo, path); return; }
  if (!res.text.trim()) { body.innerHTML = '<div class="empty"><p>No text changes (e.g. mode change or binary file)</p></div>'; return; }
  const st = body.scrollTop;
  let banner = '';
  if (res.truncated) {
    const mb = (res.bytes / 1048576).toFixed(1);
    banner = `<div class="big-diff"><b>Large diff</b> · showing ${res.shownLines.toLocaleString('en')} of ${res.totalLines.toLocaleString('en')} lines (${mb} MB)
      <span class="bd-actions">${res.shownLines < 60000 ? `<button class="pill" id="moreDiff">Show ${DIFF_STEP.toLocaleString('en')} more</button>` : ''}
      <button class="pill" id="openExt">Open file</button></span></div>`;
  }
  body.innerHTML = banner + renderPatch(res.text, untracked) + (res.truncated ? banner.replace(/id="(moreDiff|openExt)"/g, 'data-$1="1"') : '');
  if (silent) body.scrollTop = st;
  body.querySelectorAll('#moreDiff,[data-moreDiff]').forEach(b => b.onclick = () => { diffView.limit += DIFF_STEP; diffView.sig = ''; showDiff(path, staged, true); });
  body.querySelectorAll('#openExt,[data-openExt]').forEach(b => b.onclick = () => window.api.openFile(state.repo, path));
}
// Commit-Ansicht: links Baum der geänderten Dateien (wie bei Staged), rechts Diff
async function showCommit(hash) {
  state.selected = { commit: hash };
  renderStatus();
  document.querySelectorAll('.hrow').forEach(r => r.classList.toggle('selected', r.dataset.hash === hash));
  let c;
  try { c = await run(() => window.api.show(state.repo, hash)); } catch { return; }
  if (!state.selected || state.selected.commit !== hash) return;
  const [subject, ...rest] = c.message.split('\n');
  $('contentHead').textContent = `commit ${c.hash.slice(0, 10)} · ${c.files.length} file${c.files.length === 1 ? '' : 's'}`;
  $('contentBody').innerHTML = `<div class="cdetail"><h3>${esc(subject)}</h3>
    ${rest.join('\n').trim() ? `<pre>${esc(rest.join('\n').trim())}</pre>` : ''}
    <div class="cmeta"><span class="avatar" style="background:${colorFor(c.author)}">${esc(initials(c.author))}</span>
      <span><b style="color:var(--text)">${esc(c.author)}</b> &lt;${esc(c.email)}&gt;</span><span>${esc(c.date)}</span>
      <code>${c.hash}</code>${c.parents.length > 1 ? '<span>merge commit (diff vs. first parent)</span>' : ''}</div></div>
    <div class="csplit"><div class="ctree"><div class="ctree-head"><span>Changed files</span><span class="count">${c.files.length}</span>
      <span class="search-wrap"><input class="search" id="ctreeFilter" placeholder="Filter…"></span></div><div class="ctree-body tree" id="ctreeBody"></div></div>
    <div class="cdiff" id="cdiff">${c.patch.trim() ? renderPatch(c.patch) : '<div class="hint">No file changes</div>'}</div></div>`;
  $('contentBody').scrollTop = 0;
  const files = c.files.map(f => ({ ...f, y: ' ', commit: true }));
  let active = null;
  const draw = () => {
    const shown = filterFiles(files, $('ctreeFilter').value);
    renderCommitTree($('ctreeBody'), shown, active, async (f) => {
      active = f.path; draw();
      $('cdiff').innerHTML = '<div class="hint">Loading…</div>';
      const res = await window.api.showFile(state.repo, hash, f.path, 3000).catch(e => ({ text: '', note: cleanErr(e) }));
      if (active !== f.path) return;
      $('cdiff').innerHTML = (res.truncated ? `<div class="big-diff"><b>Large diff</b> · showing ${res.shownLines.toLocaleString('en')} of ${res.totalLines.toLocaleString('en')} lines</div>` : '') +
        (res.text.trim() ? renderPatch(res.text) : `<div class="hint">${esc(res.note || 'No text changes (binary file?)')}</div>`);
      $('cdiff').scrollTop = 0;
    });
  };
  $('ctreeFilter').oninput = draw;
  draw();
}

function renderCommitTree(el, files, activePath, onPick) {
  el.innerHTML = '';
  if (!files.length) { el.innerHTML = '<div class="tree-empty">No files</div>'; return; }
  const frag = document.createDocumentFragment();
  const walk = (node, depth) => {
    for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const row = document.createElement('div');
      row.className = 'row folder'; row.style.paddingLeft = (6 + depth * 14) + 'px';
      row.innerHTML = `<span class="twist">▼</span><span class="ficon">${ICON_FOLDER}</span><span class="name">${esc(name)}</span><span class="fcount">${collectFiles(child).length}</span>`;
      frag.appendChild(row); walk(child, depth + 1);
    }
    for (const f of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) {
      const row = document.createElement('div');
      row.className = 'row' + (f.path === activePath ? ' selected' : ''); row.style.paddingLeft = (6 + depth * 14) + 'px'; row.title = f.path;
      row.innerHTML = `<span class="twist"></span><span class="ficon">${ICON_FILE}</span><span class="name">${esc(baseName(f.path))}</span><span class="st ${f.x}">${f.x}</span>`;
      row.onclick = () => onPick(f);
      row._ctx = null;
      frag.appendChild(row);
    }
  };
  walk(buildTree(files), 0);
  el.appendChild(frag);
}
// ---------- Commit ----------
function updateCommitBtn() {
  const can = state.repo && state.status && $('summary').value.trim() && (stagedFiles().length || $('amend').checked);
  $('commitBtn').disabled = !can;
  const none = !state.status || !stagedFiles().length;
  ['suggestBtn', 'reviewBtn'].forEach(id => { const b = $(id); if (!b.classList.contains('loading')) { b.disabled = none; b.title = none ? 'Stage some files first' : (id === 'reviewBtn' ? 'Let Claude review your staged changes' : 'Let Claude write a commit message'); } });
}
$('summary').oninput = updateCommitBtn;
$('amend').onchange = updateCommitBtn;
const ctrlEnter = (e) => { if (e.key === 'Enter' && e.ctrlKey && !$('commitBtn').disabled) doCommit(); };
$('summary').onkeydown = ctrlEnter; $('description').onkeydown = ctrlEnter;
$('commitBtn').onclick = doCommit;

async function doCommit() {
  const desc = $('description').value.trim();
  const msg = $('summary').value.trim() + (desc ? '\n\n' + desc : '');
  try { await run(() => window.api.commit(state.repo, msg, $('amend').checked)); } catch { sfx('error'); shake($('commitBtn')); return; }
  celebrate($('commitBtn'), msg.split('\n')[0]);
  $('summary').value = ''; $('description').value = ''; $('amend').checked = false;
  await refresh(); refreshRefs();
}

// ---------- Claude ----------
async function withLoading(btn, fn) {
  if (btn.disabled) return;
  btn.disabled = true; btn.classList.add('loading');
  try { return await fn(); } catch {} finally { btn.disabled = false; btn.classList.remove('loading'); }
}
$('suggestBtn').onclick = () => withLoading($('suggestBtn'), async () => {
  if (!state.repo) return;
  const res = await run(() => window.api.claudeSuggest(state.repo));
  showUsage('Suggest', res.usage);
  const text = res.text;
  const clean = text.replace(/^```\w*\n?|```$/g, '').trim();
  typeInto($('summary'), clean.split('\n')[0].replace(/^["']|["']$/g, '').trim());
});
$('reviewBtn').onclick = () => withLoading($('reviewBtn'), async () => {
  if (!state.repo) return;
  showPane('viewer');
  state.selected = null; renderStatus();
  const n = stagedFiles().length;
  $('contentHead').textContent = 'Claude review · staged changes';
  $('contentBody').innerHTML = `<div class="empty review-wait"><div class="orb"><span>✦</span></div>
    <h1>Claude is reviewing ${n} staged file${n === 1 ? '' : 's'}…</h1><p id="reviewTimer">0 s</p></div>`;
  const t0 = Date.now(), timer = setInterval(() => { const el = $('reviewTimer'); if (el) el.textContent = Math.round((Date.now() - t0) / 1000) + ' s'; }, 500);
  try {
    const res = await window.api.claudeReview(state.repo);
    sfx('ai'); showUsage('Review', res.usage);
    $('contentBody').innerHTML = `<div class="review"><span class="review-tag">✦ Claude · ${Math.round((Date.now() - t0) / 1000)} s${res.usage ? ' · ' + fmtTok(res.usage.total) + ' tokens' + (res.usage.cost != null ? ' · ' + fmtCost(res.usage.cost) : '') : ''}</span>${renderMd(res.text)}</div>`;
  } catch (e) {
    sfx('error');
    $('contentBody').innerHTML = `<div class="empty"><h1>Review failed</h1><p>${esc(cleanErr(e))}</p></div>`;
  } finally { clearInterval(timer); }
});
function renderMd(md) {
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  let html = '', inList = false, inCode = false;
  for (const raw of md.split('\n')) {
    if (raw.startsWith('```')) {
      if (inList) { html += '</ul>'; inList = false; }
      html += inCode ? '</pre>' : '<pre class="diff" style="padding:10px 14px;background:#10131a;border-radius:8px">';
      inCode = !inCode; continue;
    }
    if (inCode) { html += esc(raw) + '\n'; continue; }
    const li = raw.match(/^\s*[-*]\s+(.*)/);
    if (li) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${inline(li[1])}</li>`; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    const h = raw.match(/^(#{1,4})\s+(.*)/);
    if (h) html += `<h2>${inline(h[2])}</h2>`;
    else if (raw.trim()) html += `<p>${inline(raw)}</p>`;
  }
  return html + (inList ? '</ul>' : '') + (inCode ? '</pre>' : '');
}

// ---------- Branches ----------
function renderBranches() {
  const term = $('branchFilter').value.trim().toLowerCase();
  const match = (b) => !term || b.name.toLowerCase().includes(term) || (b.author || '').toLowerCase().includes(term);
  const list = state.branches.filter(match);
  $('branchCount').textContent = state.branches.length;
  const t = $('branchFilter').value.trim();
  const row = (b) => `<div class="brow ${b.current ? 'current' : ''}" data-name="${esc(b.name)}" data-remote="${b.remote ? 1 : 0}"
      title="${esc(b.name)}\n${esc(b.hash)} · ${esc(b.subject)}\n${esc(b.author)} · ${esc(b.when)}\nDouble-click to check out">
      <span class="bi">${b.remote ? ICON_CLOUD : ICON_BRANCH}</span>
      <span class="bn">${highlight(b.name, t)}${b.track ? `<span class="track">${esc(b.track.replace('ahead ', '↑').replace('behind ', '↓').replace(/[\[\],]/g, ''))}</span>` : ''}</span>
      <span class="bm"><span class="ba">${highlight(b.author || '', t)}</span><br>${esc(b.when)}</span></div>`;
  const local = list.filter(b => !b.remote), remote = list.filter(b => b.remote);
  $('branchList').innerHTML = (!list.length ? '<div class="hint">No matching branches</div>' : '') +
    (local.length ? `<div class="bgroup">Local · ${local.length}</div>` + local.map(row).join('') : '') +
    (remote.length ? `<div class="bgroup">Remote · ${remote.length}</div>` + remote.map(row).join('') : '');
}
$('branchFilter').oninput = renderBranches;
$('branchList').ondblclick = async (e) => {
  const r = e.target.closest('.brow'); if (!r || r.classList.contains('current')) return;
  try { await run(() => window.api.switchBranch(state.repo, r.dataset.name, r.dataset.remote === '1'), 'Switched branch'); } catch {}
  await refresh(); refreshRefs();
};
$('branchList').onclick = (e) => {
  const r = e.target.closest('.brow'); if (!r) return;
  const b = state.branches.find(x => x.name === r.dataset.name);
  if (b) { const c = state.graph.find(g => g.short === b.hash || g.hash.startsWith(b.hash)); if (c) showCommit(c.hash); }
};

// ---------- History: commit graph ----------
function layoutGraph(commits) {
  let lanes = [], maxL = 1;
  const rows = [];
  for (const c of commits) {
    let col = lanes.indexOf(c.hash);
    if (col === -1) { col = lanes.indexOf(null); if (col === -1) { col = lanes.length; lanes.push(null); } }
    const before = lanes.slice();
    const merging = [];
    before.forEach((h, i) => { if (h === c.hash && i !== col) merging.push(i); });
    const after = lanes.slice();
    merging.forEach(i => { after[i] = null; });
    after[col] = null;
    const parentCols = [];
    c.parents.forEach((p, k) => {
      let pc = after.indexOf(p);
      if (pc === -1) {
        if (k === 0) pc = col;
        else { pc = after.indexOf(null); if (pc === -1 || pc === col) { pc = after.findIndex((h, i) => h === null && i !== col); if (pc === -1) { pc = after.length; after.push(null); } } }
        after[pc] = p;
      }
      parentCols.push(pc);
    });
    while (after.length && after[after.length - 1] === null) after.pop();
    rows.push({ c, col, before, merging, parentCols });
    maxL = Math.max(maxL, before.length, after.length, col + 1);
    lanes = after;
  }
  return { rows, maxL: Math.min(maxL, 24) };
}

const RH = 28, LW = 14;
let laneW = LW;
const lx = (i) => 10 + Math.min(i, 23) * laneW;
const curve = (x1, y1, x2, y2) => x1 === x2 ? `M${x1} ${y1}L${x2} ${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`;
const laneColor = (i) => PALETTE[i % PALETTE.length];

function graphSvg(r, width) {
  const mid = RH / 2, x = lx(r.col);
  let p = '';
  r.before.forEach((h, i) => { if (h && h !== r.c.hash) p += `<path d="M${lx(i)} 0L${lx(i)} ${RH}" stroke="${laneColor(i)}"/>`; });
  r.merging.forEach(i => { p += `<path d="${curve(lx(i), 0, x, mid)}" stroke="${laneColor(i)}"/>`; });
  if (r.before[r.col] === r.c.hash) p += `<path d="M${x} 0L${x} ${mid}" stroke="${laneColor(r.col)}"/>`;
  r.parentCols.forEach(pc => { p += `<path d="${curve(x, mid, lx(pc), RH)}" stroke="${laneColor(pc)}"/>`; });
  const col = laneColor(r.col);
  const node = r.c.parents.length > 1
    ? `<circle cx="${x}" cy="${mid}" r="5" fill="#141821" stroke="${col}" stroke-width="2.2"/>`
    : `<circle cx="${x}" cy="${mid}" r="4" fill="${col}"/>`;
  return `<svg class="g" width="${width}" height="${RH}" fill="none" stroke-width="2">${p}${node}</svg>`;
}

function refPills(refs) {
  if (!refs) return '';
  return refs.split(', ').filter(r => r && r !== 'origin/HEAD').map(r => {
    if (r.startsWith('HEAD -> ')) return `<span class="ref head">${esc(r.slice(8))}</span>`;
    if (r === 'HEAD') return `<span class="ref head">HEAD</span>`;
    if (r.startsWith('tag: ')) return `<span class="ref tag">${esc(r.slice(5))}</span>`;
    if (state.branches.some(b => b.remote && b.name === r)) return `<span class="ref remote">${esc(r)}</span>`;
    return `<span class="ref local">${esc(r)}</span>`;
  }).join('');
}

function renderGraph() {
  const { rows, maxL } = layoutGraph(state.graph);
  laneW = Math.max(5, Math.min(LW, 150 / maxL)); // viele Branches → Spuren enger, Graph höchstens ~170px breit
  const width = lx(maxL - 1) + 12;
  const sel = state.selected && state.selected.commit;
  $('historyCount').textContent = state.graph.length ? state.graph.length + (state.graph.length >= 800 ? '+' : '') : '';
  $('historyList').innerHTML = rows.length ? rows.map(r => `<div class="hrow ${sel === r.c.hash ? 'selected' : ''}" data-hash="${r.c.hash}" title="${esc(r.c.short)} · ${esc(r.c.author)}">
      ${graphSvg(r, width)}<span class="hs">${refPills(r.c.refs)}<span class="subj">${esc(r.c.subject)}</span></span>
      <span class="ha">${esc(r.c.author)}</span><span class="hw">${esc(r.c.when.replace(' ago', ''))}</span></div>`).join('')
    : '<div class="hint">No commits yet</div>';
}

// ---------- History: search ----------
// Streaming-Suche: Ergebnisse erscheinen sofort, neueste zuerst; Pause/Weiter/Stopp
const MAX_ROWS = 3000;
const srch = { id: 0, term: '', mode: '', count: 0, shown: 0, people: new Map(), files: new Set(), paused: false, done: true };

function searchRowHtml(c, mode, term) {
  const hl = mode === 'message' ? term : '';
  return `<div class="hrow flat ${state.selected && state.selected.commit === c.hash ? 'selected' : ''}" data-hash="${c.hash}" data-author="${esc(c.author)}">
    <span class="hs"><span class="subj">${refPills(c.refs)} ${highlight(c.subject, hl)}</span>
    ${c.files ? `<span class="hfiles" title="${esc(c.files.join('\n'))}">${esc(c.files.slice(0, 3).join(', '))}${c.files.length > 3 ? ` +${c.files.length - 3}` : ''}</span>` : ''}</span>
    <span class="ha">${highlight(c.author, mode === 'author' ? term : '')}</span><span class="hw">${esc(c.when.replace(' ago', ''))}</span></div>`;
}

function renderSearchStatus() {
  const el = $('searchStatus'); if (!el) return;
  const s = srch;
  const state_ = s.done ? (s.cancelled ? 'Stopped' : 'Done') : s.paused ? 'Paused' : 'Searching';
  el.className = 'search-status ' + (s.done ? 'done' : s.paused ? 'paused' : 'running');
  el.innerHTML = `<span class="ss-dot"></span><span class="ss-text"><b>${state_}</b> · ${s.count.toLocaleString('en')} commit${s.count === 1 ? '' : 's'} found
      ${s.count > MAX_ROWS ? ` · showing first ${MAX_ROWS.toLocaleString('en')}` : ''}${s.error ? ` · <span style="color:var(--red)">${esc(s.error)}</span>` : ''}</span>
    ${s.done ? '' : `<button class="pill" id="ssPause">${s.paused ? '▶ Resume' : '⏸ Pause'}</button><button class="pill" id="ssStop">■ Stop</button>`}`;
  $('historyCount').textContent = s.count.toLocaleString('en') + (s.done ? ' found' : '…');
  if (!s.done) {
    $('ssPause').onclick = async () => {
      s.paused = !s.paused;
      await (s.paused ? window.api.searchPause(s.id) : window.api.searchResume(s.id));
      renderSearchStatus();
    };
    $('ssStop').onclick = () => window.api.searchCancel(s.id);
  }
}

function renderPeople() {
  const el = $('searchPeople'); if (!el) return;
  const list = [...srch.people.values()].sort((a, b) => b.lastAt - a.lastAt);
  const active = el.dataset.active || '';
  el.innerHTML = `<div class="people-title">Who changed <b>“${esc(srch.term)}”</b> · ${srch.files.size} matching file${srch.files.size === 1 ? '' : 's'}, most recent first</div>` +
    list.slice(0, 30).map(p => `<div class="person ${p.author === active ? 'active' : ''}" data-author="${esc(p.author)}" title="Show only commits by ${esc(p.author)}" style="${active && p.author !== active ? 'opacity:.45' : ''}">
      <span class="avatar" style="background:${colorFor(p.author)}">${esc(initials(p.author))}</span>
      <span class="pn">${esc(p.author)}</span><span class="pm">${p.count} commit${p.count === 1 ? '' : 's'} · ${esc(p.lastWhen)}</span></div>`).join('') +
    (list.length > 30 ? `<div class="pm" style="padding-top:4px">+${list.length - 30} more</div>` : '');
}

window.api.onSearch((kind, id, data) => {
  if (id !== srch.id) return; // alte Suche
  if (kind === 'chunk') {
    srch.count += data.length;
    if (srch.mode === 'path') {
      for (const c of data) {
        c.files.forEach(f => srch.files.add(f));
        const p = srch.people.get(c.author) || { author: c.author, count: 0, lastAt: 0, lastWhen: '' };
        p.count++; if (c.at > p.lastAt) { p.lastAt = c.at; p.lastWhen = c.when; }
        srch.people.set(c.author, p);
      }
      renderPeople();
    }
    const room = MAX_ROWS - srch.shown;
    if (room > 0) {
      const part = data.slice(0, room);
      srch.shown += part.length;
      const active = $('searchPeople')?.dataset.active;
      const html = part.map(c => searchRowHtml(c, srch.mode, srch.term)).join('');
      const box = $('searchResults');
      box.insertAdjacentHTML('beforeend', html);
      if (active) box.querySelectorAll('.hrow').forEach(r => { r.style.display = r.dataset.author === active ? '' : 'none'; });
      $('searchEmpty')?.remove();
    }
    renderSearchStatus();
  } else {
    srch.done = true; srch.cancelled = data.cancelled; srch.error = data.error;
    if (!srch.count) $('searchResults').innerHTML = `<div class="hint" id="searchEmpty">${srch.mode === 'path' ? `No file or folder matching “${esc(srch.term)}”` : 'No commits found'}</div>`;
    renderSearchStatus();
  }
});

async function runSearch() {
  const term = $('histSearch').value.trim();
  if (!state.repo) return;
  if (srch.id && !srch.done) window.api.searchCancel(srch.id);
  if (!term) { srch.id = 0; srch.done = true; renderGraph(); return; }
  Object.assign(srch, { term, mode: state.histMode, count: 0, shown: 0, people: new Map(), files: new Set(), paused: false, done: false, cancelled: false, error: '' });
  $('historyList').innerHTML = `<div class="search-status running" id="searchStatus"></div>
    ${srch.mode === 'path' ? '<div class="people" id="searchPeople"></div>' : ''}
    <div id="searchResults"><div class="hint" id="searchEmpty">Searching newest commits first…</div></div>`;
  // Hash direkt aus dem geladenen Graphen nehmen (sofort da)
  if (srch.mode === 'message' && /^[0-9a-f]{4,40}$/i.test(term)) {
    const hit = state.graph.find(g => g.hash.startsWith(term.toLowerCase()));
    if (hit) { $('searchResults').innerHTML = searchRowHtml(hit, 'message', ''); }
  }
  srch.id = await window.api.searchStart(state.repo, srch.mode, term);
  renderSearchStatus(); if (srch.mode === 'path') renderPeople();
}const debouncedSearch = debounce(runSearch, 350);
$('histSearch').oninput = debouncedSearch;
$('histSearch').onkeydown = (e) => { if (e.key === 'Enter') runSearch(); if (e.key === 'Escape') { $('histSearch').value = ''; runSearch(); } };
$('histMode').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  state.histMode = b.dataset.mode;
  $('histMode').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  $('histSearch').placeholder = { message: 'Search commits or hash…', author: 'Search by author…', path: 'File, folder or object, e.g. Holder Enemies' }[state.histMode];
  $('histSearch').focus();
  runSearch();
};
$('historyList').onclick = (e) => {
  const person = e.target.closest('.person');
  if (person) {
    // Klick auf eine Person filtert die Liste; erneuter Klick zeigt wieder alle
    const box = $('searchPeople');
    box.dataset.active = box.dataset.active === person.dataset.author ? '' : person.dataset.author;
    renderPeople();
    document.querySelectorAll('#searchResults .hrow').forEach(r => { r.style.display = !box.dataset.active || r.dataset.author === box.dataset.active ? '' : 'none'; });
    return;
  }
  const r = e.target.closest('.hrow'); if (r) showCommit(r.dataset.hash);
};

// ---------- Sync (Fetch / Pull / Push) ----------
function syncMode() {
  const s = state.status;
  if (!s || !s.branch) return 'fetch';
  if (s.behind > 0) return 'pull';
  if (s.ahead > 0 || !s.upstream) return 'push';
  return 'fetch';
}
// Saubere, zentrierte SVG-Icons: Fetch dreht sich um die Mitte, Pull/Push fliegen wie eine Rakete
const SYNC_ICONS = {
  fetch: '<svg viewBox="0 0 16 16" class="ic-fetch"><path d="M8 2.5a5.5 5.5 0 0 1 5.2 3.7.75.75 0 1 1-1.42.5A4 4 0 0 0 4.4 5.5H6a.75.75 0 0 1 0 1.5H2.75A.75.75 0 0 1 2 6.25V3a.75.75 0 0 1 1.5 0v1.32A5.48 5.48 0 0 1 8 2.5Zm5.25 6.75a.75.75 0 0 1 .75.75V13a.75.75 0 0 1-1.5 0v-1.32A5.5 5.5 0 0 1 2.8 9.8a.75.75 0 1 1 1.42-.5 4 4 0 0 0 7.38 1.2H10a.75.75 0 0 1 0-1.5h3.25Z"/></svg>',
  pull: '<span class="fly fly-down"><svg viewBox="0 0 16 16"><path d="M8 1.75a.75.75 0 0 1 .75.75v8.69l3.22-3.22a.75.75 0 1 1 1.06 1.06l-4.5 4.5a.75.75 0 0 1-1.06 0l-4.5-4.5a.75.75 0 0 1 1.06-1.06l3.22 3.22V2.5A.75.75 0 0 1 8 1.75Z"/></svg><i class="trail"></i></span>',
  push: '<span class="fly fly-up"><svg viewBox="0 0 16 16"><path d="M8 14.25a.75.75 0 0 1-.75-.75V4.81L4.03 8.03a.75.75 0 0 1-1.06-1.06l4.5-4.5a.75.75 0 0 1 1.06 0l4.5 4.5a.75.75 0 0 1-1.06 1.06L8.75 4.81v8.69a.75.75 0 0 1-.75.75Z"/></svg><i class="trail"></i></span>',
};
function updateSync() {
  const s = state.status, mode = syncMode();
  $('syncLabel').textContent = { fetch: 'Fetch origin', pull: `Pull ${s.behind} ↓`, push: s.upstream ? `Push ${s.ahead} ↑` : 'Publish branch' }[mode];
  const btn = $('syncBtn');
  if (btn.dataset.mode !== mode) {
    btn.dataset.mode = mode;
    $('syncIcon').innerHTML = SYNC_ICONS[mode];
  }
  btn.classList.toggle('attention', mode !== 'fetch');
  const n = mode === 'pull' ? s.behind : mode === 'push' ? s.ahead : 0;
  $('syncBadge').textContent = n || '';
  $('syncBadge').classList.toggle('hidden', !n);
  $('syncValue').textContent = state.lastFetch ? 'Last fetched ' + timeAgo(state.lastFetch) : (s.upstream || 'origin');
}
function timeAgo(t) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m === 1 ? '1 minute ago' : `${m} minutes ago`;
}
function setBusy(b) {
  state.busy = b; const btn = $('syncBtn');
  btn.classList.toggle('busy', b);
  if (!b) { btn.classList.remove('launch'); void btn.offsetWidth; }
}
$('syncBtn').onclick = async () => {
  if (!state.repo || state.busy) return;
  const mode = syncMode(), s = state.status;
  setBusy(true);
  if (mode !== 'fetch') $('syncBtn').classList.add('launch');
  try {
    if (mode === 'pull') await run(() => window.api.pull(state.repo), 'Pulled');
    else if (mode === 'push') await run(() => window.api.push(state.repo, s.branch, !!s.upstream), 'Pushed');
    else { await run(() => window.api.fetch(state.repo), 'Fetched'); state.lastFetch = Date.now(); }
  } catch {} finally { setBusy(false); await refresh(); refreshRefs(); }
};
async function autoFetch() {
  if (!state.repo || state.busy) return;
  setBusy(true);
  try { await window.api.fetch(state.repo); state.lastFetch = Date.now(); } catch {}
  setBusy(false);
  await refresh(); refreshRefs();
}
function startAutoFetch() {
  clearInterval(state.fetchTimer);
  state.fetchTimer = setInterval(autoFetch, state.fetchMinutes * 60000);
}
window.addEventListener('focus', () => { refresh(); refreshRefs(); });
setInterval(() => { if (document.hasFocus()) refresh(); else if (state.status) updateSync(); }, 4000);

// ---------- Menus ----------
const MENUS = ['repoMenu', 'branchMenu', 'panelsMenu'];
function closeMenus() { MENUS.forEach(m => $(m).classList.add('hidden')); }
document.addEventListener('click', (e) => { if (!e.target.closest('.dropdown, .tb-btn')) closeMenus(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });
function placeMenu(menu, btn) {
  const r = btn.getBoundingClientRect();
  menu.style.left = Math.min(r.left, window.innerWidth - 370) + 'px';
}

$('repoBtn').onclick = async () => {
  const m = $('repoMenu');
  if (!m.classList.contains('hidden')) return closeMenus();
  closeMenus();
  const s = await window.api.getSettings();
  const recent = s.recent || [];
  m.innerHTML = `<div class="dd-item" data-act="open">＋ Open repository…</div>` +
    (state.repo ? `<div class="dd-item" data-act="reveal">↗ Show in Explorer</div>` : '') +
    (recent.length ? '<div class="dd-sep"></div>' : '') +
    recent.map(r => `<div class="dd-item ${r === state.repo ? 'current' : ''}" data-path="${esc(r)}">
      ${esc(r.split(/[\\/]/).pop())}<div class="dd-sub">${esc(r)}</div></div>`).join('');
  m.onclick = async (e) => {
    const it = e.target.closest('.dd-item'); if (!it) return;
    closeMenus();
    if (it.dataset.act === 'open') { const d = await window.api.pickRepo(); if (d) openRepo(d).catch(() => {}); }
    else if (it.dataset.act === 'reveal') window.api.reveal(state.repo);
    else openRepo(it.dataset.path).catch(() => {});
  };
  placeMenu(m, $('repoBtn')); m.classList.remove('hidden');
};

$('branchBtn').onclick = async () => {
  const m = $('branchMenu');
  if (!state.repo) return;
  if (!m.classList.contains('hidden')) return closeMenus();
  closeMenus();
  let branches = [];
  try { branches = await run(() => window.api.branches(state.repo)); } catch { return; }
  m.innerHTML = `<div class="dd-item" data-act="new">＋ New branch…</div><div class="dd-sep"></div>` +
    branches.map(b => `<div class="dd-item ${b === state.status.branch ? 'current' : ''}" data-b="${esc(b)}">${esc(b)}</div>`).join('');
  m.onclick = async (e) => {
    const it = e.target.closest('.dd-item'); if (!it) return;
    if (it.dataset.act === 'new') {
      it.outerHTML = `<div style="padding:4px"><input class="dd-input" id="newBranchInput" placeholder="Branch name, press Enter"></div>`;
      const inp = $('newBranchInput'); inp.focus();
      inp.onkeydown = async (ev) => {
        if (ev.key === 'Enter' && inp.value.trim()) {
          closeMenus();
          try { await run(() => window.api.newBranch(state.repo, inp.value.trim()), 'Branch created'); } catch {}
          await refresh(); refreshRefs();
        }
      };
      return;
    }
    closeMenus();
    if (it.dataset.b !== state.status.branch) {
      try { await run(() => window.api.checkout(state.repo, it.dataset.b), 'Switched to ' + it.dataset.b); } catch {}
      await refresh(); refreshRefs();
    }
  };
  placeMenu(m, $('branchBtn')); m.classList.remove('hidden');
};

// "Stage all" / "Unstage all" wirken bei aktivem Filter nur auf die gefilterten Dateien
$('stageAll').onclick = () => { const p = filterFiles(unstagedFiles(), $('unstagedFilter').value).map(f => f.path); if (p.length) toggleStage(p, false); };
$('unstageAll').onclick = () => { const p = filterFiles(stagedFiles(), $('stagedFilter').value).map(f => f.path); if (p.length) toggleStage(p, true); };
$('openRepoBig').onclick = async () => { const d = await window.api.pickRepo(); if (d) openRepo(d).catch(() => {}); };

// =====================================================================
// Modular workspace: Spalten mit gestapelten Panels, alles verschieb- und skalierbar
// =====================================================================
const PANEL_NAMES = { unstaged: 'Unstaged', staged: 'Staged', commit: 'Commit', viewer: 'Viewer', branches: 'Branches', history: 'History' };
const DEFAULT_LAYOUT = {
  cols: [
    { size: 360, panes: [{ id: 'unstaged', size: 300 }, { id: 'staged', size: 220 }, { id: 'commit', size: 320 }] },
    { size: 760, panes: [{ id: 'viewer', size: 600 }] },
    { size: 460, panes: [{ id: 'branches', size: 260 }, { id: 'history', size: 560 }] },
  ],
};
let layout = structuredClone(DEFAULT_LAYOUT);
const paneEl = (id) => document.querySelector(`.pane[data-pane="${id}"]`);
const visibleIds = () => layout.cols.flatMap(c => c.panes.map(p => p.id));
let saveTimer;
function saveLayout() { clearTimeout(saveTimer); saveTimer = setTimeout(() => window.api.setSettings({ workspace: layout }), 300); }

function validLayout(l) {
  if (!l || !Array.isArray(l.cols)) return false;
  const ids = l.cols.flatMap(c => (c.panes || []).map(p => p.id));
  return ids.every(id => PANEL_NAMES[id]) && new Set(ids).size === ids.length;
}

function applyLayout() {
  layout.cols = layout.cols.filter(c => c.panes.length);
  const ws = $('workspace');
  // Panels zurück in den Store, dann Spalten neu aufbauen
  document.querySelectorAll('.pane').forEach(p => $('paneStore').appendChild(p));
  ws.innerHTML = '';
  layout.cols.forEach((col, ci) => {
    if (ci > 0) {
      const s = document.createElement('div');
      s.className = 'colsplit';
      s.onmousedown = (e) => startResize(e, 'x', ci - 1, ci, null, s);
      ws.appendChild(s);
    }
    const c = document.createElement('div');
    c.className = 'col';
    c.style.flex = `${col.size} 1 0px`;
    col.panes.forEach((p, pi) => {
      if (pi > 0) {
        const s = document.createElement('div');
        s.className = 'hsplit';
        s.onmousedown = (e) => startResize(e, 'y', pi - 1, pi, ci, s);
        c.appendChild(s);
      }
      const el = paneEl(p.id);
      el.style.flex = `${p.size} 1 0px`;
      c.appendChild(el);
    });
    ws.appendChild(c);
  });
}

// Größe ändern: Spalten (x) oder Panels innerhalb einer Spalte (y)
function startResize(e, axis, ai, bi, colIndex, handle) {
  e.preventDefault();
  const items = axis === 'x' ? layout.cols : layout.cols[colIndex].panes;
  const els = axis === 'x' ? [...$('workspace').querySelectorAll(':scope > .col')] : items.map(p => paneEl(p.id));
  const dim = (el) => axis === 'x' ? el.getBoundingClientRect().width : el.getBoundingClientRect().height;
  items.forEach((it, i) => { it.size = dim(els[i]); });
  const a = items[ai], b = items[bi], sa = a.size, sb = b.size;
  const minOf = (el) => parseFloat(getComputedStyle(el)[axis === 'x' ? 'minWidth' : 'minHeight']) || 80;
  const minA = minOf(els[ai]), minB = minOf(els[bi]);
  const start = axis === 'x' ? e.clientX : e.clientY;
  document.body.classList.add('resizing'); document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
  handle.classList.add('active');
  items.forEach((it, i) => { els[i].style.flex = `${it.size} 1 0px`; });
  const move = (ev) => {
    let d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
    d = Math.max(minA - sa, Math.min(sb - minB, d));
    a.size = sa + d; b.size = sb - d;
    els[ai].style.flex = `${a.size} 1 0px`; els[bi].style.flex = `${b.size} 1 0px`;
  };
  const up = () => {
    window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
    document.body.classList.remove('resizing'); document.body.style.cursor = ''; handle.classList.remove('active');
    saveLayout();
  };
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
}

// Drag & Drop: Panel auf ein anderes ziehen.
// Obere/untere Hälfte = darüber/darunter einsortieren, linker/rechter Rand = neue Spalte daneben.
let dragId = null;
function dropZone(el, e) {
  const r = el.getBoundingClientRect();
  const fx = (e.clientX - r.left) / r.width;
  if (fx < 0.22) return 'left';
  if (fx > 0.78) return 'right';
  return e.clientY < r.top + r.height / 2 ? 'before' : 'after';
}
const ZONES = ['drop-before', 'drop-after', 'drop-left', 'drop-right'];
function removePane(id) {
  for (const c of layout.cols) {
    const i = c.panes.findIndex(p => p.id === id);
    if (i !== -1) return c.panes.splice(i, 1)[0];
  }
  return null;
}
document.querySelectorAll('.pane').forEach(p => {
  const head = p.querySelector('.pane-head');
  head.addEventListener('dragstart', (e) => {
    if (e.target.closest('button, input')) { e.preventDefault(); return; }
    dragId = p.dataset.pane; p.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragId);
  });
  head.addEventListener('dragend', () => {
    dragId = null;
    document.querySelectorAll('.pane').forEach(x => x.classList.remove('dragging', ...ZONES));
  });
  p.addEventListener('dragover', (e) => {
    if (!dragId || dragId === p.dataset.pane) return;
    e.preventDefault();
    const z = dropZone(p, e);
    ZONES.forEach(c => p.classList.toggle(c, c === 'drop-' + z));
  });
  p.addEventListener('dragleave', (e) => { if (!p.contains(e.relatedTarget)) p.classList.remove(...ZONES); });
  p.addEventListener('drop', (e) => {
    e.preventDefault();
    const target = p.dataset.pane;
    p.classList.remove(...ZONES);
    if (!dragId || dragId === target) return;
    const zone = dropZone(p, e);
    const moved = removePane(dragId);
    const ci = layout.cols.findIndex(c => c.panes.some(x => x.id === target));
    const col = layout.cols[ci];
    if (zone === 'before' || zone === 'after') {
      const ti = col.panes.findIndex(x => x.id === target);
      moved.size = col.panes[ti].size / 2; col.panes[ti].size /= 2;
      col.panes.splice(ti + (zone === 'after' ? 1 : 0), 0, moved);
    } else {
      const w = Math.max(260, col.size / 2); col.size = Math.max(260, col.size - w / 2);
      layout.cols.splice(ci + (zone === 'right' ? 1 : 0), 0, { size: w, panes: [{ id: moved.id, size: 500 }] });
    }
    applyLayout(); saveLayout();
  });
  p.querySelector('.pane-close').onclick = () => { removePane(p.dataset.pane); applyLayout(); saveLayout(); };
});

function showPane(id) {
  if (visibleIds().includes(id)) return;
  const target = layout.cols[layout.cols.length - 1];
  if (target) target.panes.push({ id, size: 300 });
  else layout.cols.push({ size: 600, panes: [{ id, size: 400 }] });
  applyLayout(); saveLayout();
}

$('panelsBtn').onclick = () => {
  const m = $('panelsMenu');
  if (!m.classList.contains('hidden')) return closeMenus();
  closeMenus();
  const vis = visibleIds();
  m.innerHTML = Object.entries(PANEL_NAMES).map(([id, name]) =>
    `<div class="dd-item" data-id="${id}">${vis.includes(id) ? '☑' : '☐'}&nbsp; ${name}</div>`).join('') +
    `<div class="dd-sep"></div><div class="dd-item" data-act="reset">↺&nbsp; Reset layout</div>
     <div class="dd-sub" style="padding:6px 10px 4px">Drag a panel by its header: top/bottom half to stack, left/right edge for a new column.</div>`;
  m.onclick = (e) => {
    const it = e.target.closest('.dd-item'); if (!it) return;
    if (it.dataset.act === 'reset') { layout = structuredClone(DEFAULT_LAYOUT); applyLayout(); saveLayout(); closeMenus(); return; }
    const id = it.dataset.id;
    if (visibleIds().includes(id)) { removePane(id); applyLayout(); saveLayout(); } else showPane(id);
    closeMenus(); $('panelsBtn').click();
  };
  m.style.left = ''; m.style.right = '150px';
  m.classList.remove('hidden');
};

// ---------- Start ----------
(async () => {
  const s = await window.api.getSettings();
  if (validLayout(s.workspace)) layout = s.workspace;
  if (s.fetchMinutes) state.fetchMinutes = s.fetchMinutes;
  applyLayout();
  if (s.recent && s.recent[0]) openRepo(s.recent[0]).catch(() => {});
})();

// =====================================================================
// Game feel: Sounds, Ripple, Konfetti, Typewriter
// =====================================================================
let audioCtx = null, muted = false;
window.api.getSettings().then(s => { muted = !!s.muted; });
function tone(freq, dur, type = 'sine', vol = 0.06, delay = 0, slide = 0) {
  if (muted) return;
  audioCtx = audioCtx || new AudioContext();
  const t = audioCtx.currentTime + delay;
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (slide) o.frequency.exponentialRampToValueAtTime(freq * slide, t + dur);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + dur + 0.02);
}
function sfx(kind) {
  ({
    click: () => tone(900, 0.05, 'triangle', 0.025),
    stage: () => { tone(520, 0.08, 'triangle', 0.05, 0, 1.5); tone(880, 0.1, 'sine', 0.035, 0.05); },
    unstage: () => tone(700, 0.1, 'triangle', 0.045, 0, 0.6),
    commit: () => { tone(660, 0.12, 'triangle', 0.045); tone(990, 0.18, 'triangle', 0.04, 0.08); },
    ai: () => { tone(1200, 0.12, 'sine', 0.03, 0, 1.6); tone(1800, 0.15, 'sine', 0.02, 0.08, 1.3); },
    error: () => { tone(220, 0.14, 'square', 0.03); tone(165, 0.2, 'square', 0.03, 0.1); },
  }[kind] || (() => {}))();
}

// Ripple + Klick-Sound auf allen Buttons
document.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.btn, .chip, .pill, .tb-btn, .stage-btn, .seg button');
  if (!b || b.disabled) return;
  const r = b.getBoundingClientRect(), s = Math.max(r.width, r.height) * 2.2;
  const rip = document.createElement('span');
  rip.className = 'ripple';
  rip.style.cssText = `width:${s}px;height:${s}px;left:${e.clientX - r.left - s / 2}px;top:${e.clientY - r.top - s / 2}px`;
  b.appendChild(rip); setTimeout(() => rip.remove(), 600);
  if (!b.classList.contains('stage-btn')) sfx('click');
});

function shake(el) { el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake'); }

// Text Buchstabe für Buchstabe eintippen (für Claude-Vorschläge)
function typeInto(input, text) {
  input.value = ''; input.classList.add('ai-typed');
  sfx('ai');
  let i = 0;
  const step = () => {
    input.value = text.slice(0, ++i); updateCommitBtn(); updateCharCount();
    if (i < text.length) setTimeout(step, 14 + Math.random() * 18);
    else setTimeout(() => input.classList.remove('ai-typed'), 900);
  };
  step();
}

// Zeichenzähler: grün bis 50, gelb bis 72, rot darüber
function updateCharCount() {
  const n = $('summary').value.length, el = $('charCount');
  el.textContent = n ? n : '';
  el.className = 'charcount ' + (n > 72 ? 'bad' : n > 50 ? 'warn' : 'ok');
}
$('summary').addEventListener('input', updateCharCount);

// Commit-Feier: Konfetti aus dem Button + aufsteigender Text
function celebrate(btn, subject) {
  sfx('commit');
  const label = btn.querySelector('.cb-label'), old = label.innerHTML;
  btn.classList.add('done');
  label.innerHTML = '✓ Committed';
  setTimeout(() => { btn.classList.remove('done'); label.innerHTML = old; $('commitBranch') && ($('commitBranch').textContent = state.status?.branch || '–'); }, 1300);
}
// Mute-Schalter im Panels-Menü
const _panelsClick = $('panelsBtn').onclick;
$('panelsBtn').onclick = () => {
  _panelsClick();
  const m = $('panelsMenu');
  if (m.classList.contains('hidden')) return;
  const sep = document.createElement('div'); sep.className = 'dd-sep';
  const it = document.createElement('div'); it.className = 'dd-item';
  it.innerHTML = muted ? '🔇&nbsp; Sounds off' : '🔊&nbsp; Sounds on';
  it.onclick = (e) => { e.stopPropagation(); muted = !muted; window.api.setSettings({ muted }); it.innerHTML = muted ? '🔇&nbsp; Sounds off' : '🔊&nbsp; Sounds on'; sfx('click'); };
  m.insertBefore(sep, m.querySelector('.dd-sub')); m.insertBefore(it, m.querySelector('.dd-sub'));
};

// Zeilen-Animation beim Rendern neuer Dateien
const seenRows = new Set(), fxStart = Date.now();
new MutationObserver(() => {
  document.querySelectorAll('.tree .row').forEach(row => {
    const key = row.closest('.tree').id + ':' + row.title;
    if (!seenRows.has(key)) { seenRows.add(key); if (Date.now() - fxStart > 2500) row.classList.add('enter'); }
  });
}).observe(document.body, { childList: true, subtree: true });

// Clear-Button (x) ganz rechts in jedem Suchfeld
document.querySelectorAll('input.search').forEach(inp => {
  const wrap = document.createElement('span'); wrap.className = 'search-wrap';
  inp.parentNode.insertBefore(wrap, inp); wrap.appendChild(inp);
  const x = document.createElement('button'); x.className = 'clear-x'; x.title = 'Clear search'; x.innerHTML = '×';
  wrap.appendChild(x);
  const sync = () => wrap.classList.toggle('has-value', !!inp.value);
  inp.addEventListener('input', sync);
  inp.addEventListener('keyup', sync);
  x.onclick = () => { inp.value = ''; sync(); inp.dispatchEvent(new Event('input')); if (inp.id === 'histSearch') runSearch(); inp.focus(); };
});
// =====================================================================
// Rechtsklick-Menüs (nativ über Electron) + Tastenkürzel
// =====================================================================
const SEP = { type: 'separator' };
const fullPath = (p) => state.repo.replace(/[\\/]+$/, '') + '\\' + p.replace(/\//g, '\\');
const extOf = (p) => { const m = baseName(p).match(/(\.[^.]+)$/); return m ? m[1] : ''; };

// Kleiner Eingabedialog (z. B. Branch-Name)
function askText(title, placeholder = '', value = '') {
  return new Promise(resolve => {
    const ov = document.createElement('div');
    ov.className = 'modal-ov';
    ov.innerHTML = `<div class="modal"><div class="modal-title">${esc(title)}</div>
      <input class="dd-input" placeholder="${esc(placeholder)}" value="${esc(value)}">
      <div class="modal-btns"><button class="btn" data-a="c">Cancel</button><button class="btn primary" data-a="ok">OK</button></div></div>`;
    document.body.appendChild(ov);
    const inp = ov.querySelector('input'); inp.focus(); inp.select();
    const done = (v) => { ov.remove(); resolve(v); };
    ov.onclick = (e) => { if (e.target === ov || e.target.dataset.a === 'c') done(null); if (e.target.dataset.a === 'ok') done(inp.value.trim() || null); };
    inp.onkeydown = (e) => { if (e.key === 'Enter') done(inp.value.trim() || null); if (e.key === 'Escape') done(null); };
  });
}
async function act(fn, ok) { try { await run(fn, ok); } catch { sfx('error'); } await refresh(); refreshRefs(); }

async function fileMenu(ctx) {
  const files = ctx.file ? [ctx.file] : ctx.files;
  const paths = files.map(f => f.path);
  const one = ctx.file ? ctx.file.path : ctx.folder;
  const n = paths.length, staged = ctx.staged;
  const untracked = files.filter(f => f.x === '?').map(f => f.path);
  const ext = ctx.file ? extOf(one) : '';
  const items = [
    ...(ctx.file ? [{ id: 'open', label: 'Open', accelerator: 'Ctrl+Shift+Alt+O' }] : []),
    { id: 'reveal', label: 'Show in File Explorer' },
    SEP,
    { id: 'history', label: 'History…' },
    SEP,
    staged ? { id: 'unstage', label: ctx.file ? 'Unstage' : `Unstage ${n} files`, accelerator: 'Enter' }
           : { id: 'stage', label: ctx.file ? 'Stage' : `Stage ${n} files`, accelerator: 'Enter' },
    ...(!staged ? [{ id: 'discard', label: ctx.file ? 'Discard changes…' : `Discard changes in ${n} files…`, accelerator: 'Delete' }] : []),
    SEP,
    staged ? { id: 'unstageAll', label: 'Unstage All' } : { id: 'stageAll', label: 'Stage All', accelerator: 'Ctrl+Shift+Alt+S' },
    SEP,
    { label: 'Ignore', submenu: [
      { id: 'ign:path', label: `Ignore '${ctx.file ? baseName(one) : one + '/'}'` },
      ...(ext ? [{ id: 'ign:ext', label: `Ignore all '*${ext}' files` }] : []),
      ...(ctx.file && one.includes('/') ? [{ id: 'ign:dir', label: `Ignore folder '${one.slice(0, one.lastIndexOf('/'))}/'` }] : []),
    ] },
    { id: 'stash', label: `Stash ${n} File${n === 1 ? '' : 's'}…` },
    { id: 'patch', label: 'Save as Patch…' },
    SEP,
    { id: 'copy', label: 'Copy Path', accelerator: 'Ctrl+C' },
    { id: 'copyFull', label: 'Copy Full Path', accelerator: 'Ctrl+Shift+C' },
  ];
  const id = await window.api.menu(items);
  if (!id) return;
  const R = state.repo;
  switch (id) {
    case 'open': return window.api.openFile(R, one);
    case 'reveal': return window.api.showInFolder(R, one);
    case 'history': return showFileHistory(one);
    case 'stage': case 'unstage': return toggleStage(paths, staged);
    case 'discard': return discard(files);
    case 'stageAll': return $('stageAll').click();
    case 'unstageAll': return $('unstageAll').click();
    case 'ign:path': return act(() => window.api.ignore(R, '/' + (ctx.file ? one : one + '/')), 'Added to .gitignore');
    case 'ign:ext': return act(() => window.api.ignore(R, '*' + ext), 'Added to .gitignore');
    case 'ign:dir': return act(() => window.api.ignore(R, '/' + one.slice(0, one.lastIndexOf('/') + 1)), 'Added to .gitignore');
    case 'stash': {
      const msg = await askText(`Stash ${n} file${n === 1 ? '' : 's'}`, 'Stash message (optional)', `WIP ${baseName(one)}`);
      if (msg === null) return;
      return act(() => window.api.stashFiles(R, paths, msg), 'Stashed');
    }
    case 'patch': { const p = await run(() => window.api.savePatch(R, paths, staged)).catch(() => null); if (p) toast('Saved ' + p, 'ok'); return; }
    case 'copy': window.api.copy(paths.join('\n')); return toast('Path copied', 'ok');
    case 'copyFull': window.api.copy(paths.map(fullPath).join('\n')); return toast('Full path copied', 'ok');
  }
  void untracked;
}

// Datei-Historie: History-Panel auf "Files" mit dem Pfad
function showFileHistory(p) {
  showPane('history');
  const b = $('histMode').querySelector('[data-mode=path]');
  $('histMode').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  state.histMode = 'path';
  $('histSearch').value = p; $('histSearch').dispatchEvent(new Event('keyup'));
  runSearch();
}

async function commitMenu(hash) {
  const c = state.graph.find(g => g.hash === hash) || {};
  const id = await window.api.menu([
    { id: 'show', label: 'Show Changes' },
    SEP,
    { id: 'branch', label: 'Create Branch Here…' },
    { id: 'tag', label: 'Create Tag Here…' },
    SEP,
    { id: 'cherry', label: 'Cherry-pick Commit' },
    { id: 'revert', label: 'Revert Commit…' },
    SEP,
    { id: 'sha', label: 'Copy SHA', accelerator: 'Ctrl+C' },
    { id: 'msg', label: 'Copy Message' },
  ]);
  const R = state.repo;
  switch (id) {
    case 'show': return showCommit(hash);
    case 'branch': { const n = await askText('New branch at ' + hash.slice(0, 8), 'branch-name'); if (n) act(() => window.api.gitRun(R, ['switch', '-c', n, hash]), 'Branch created'); return; }
    case 'tag': { const n = await askText('New tag at ' + hash.slice(0, 8), 'v1.0.0'); if (n) act(() => window.api.gitRun(R, ['tag', n, hash]), 'Tag created'); return; }
    case 'cherry': if (await window.api.confirm(`Cherry-pick "${c.subject || hash.slice(0, 8)}" onto ${state.status.branch}?`)) act(() => window.api.gitRun(R, ['cherry-pick', hash]), 'Cherry-picked'); return;
    case 'revert': if (await window.api.confirm(`Revert "${c.subject || hash.slice(0, 8)}"?`, 'This creates a new commit that undoes the changes.', 'Revert')) act(() => window.api.gitRun(R, ['revert', '--no-edit', hash]), 'Reverted'); return;
    case 'sha': window.api.copy(hash); return toast('SHA copied', 'ok');
    case 'msg': window.api.copy(c.subject || ''); return toast('Message copied', 'ok');
  }
}

async function branchMenu(name, remote) {
  const cur = state.status && state.status.branch;
  const isCur = !remote && name === cur;
  const id = await window.api.menu([
    { id: 'checkout', label: 'Checkout', enabled: !isCur },
    { id: 'merge', label: `Merge into '${cur}'…`, enabled: !isCur },
    SEP,
    { id: 'new', label: 'New Branch from Here…' },
    ...(!remote ? [{ id: 'rename', label: 'Rename…' }, { id: 'push', label: 'Push', enabled: true }] : []),
    SEP,
    { id: 'copy', label: 'Copy Branch Name' },
    ...(!remote ? [SEP, { id: 'delete', label: 'Delete…', enabled: !isCur }] : []),
  ]);
  const R = state.repo;
  switch (id) {
    case 'checkout': return act(() => window.api.switchBranch(R, name, remote), 'Switched branch');
    case 'merge': if (await window.api.confirm(`Merge '${name}' into '${cur}'?`, '', 'Merge')) act(() => window.api.gitRun(R, ['merge', '--no-edit', name]), 'Merged'); return;
    case 'new': { const n = await askText(`New branch from '${name}'`, 'branch-name'); if (n) act(() => window.api.gitRun(R, ['switch', '-c', n, name]), 'Branch created'); return; }
    case 'rename': { const n = await askText(`Rename '${name}'`, 'new-name', name); if (n && n !== name) act(() => window.api.gitRun(R, ['branch', '-m', name, n]), 'Renamed'); return; }
    case 'push': return act(() => window.api.gitRun(R, ['push', '-u', 'origin', name]), 'Pushed');
    case 'copy': window.api.copy(name); return toast('Branch name copied', 'ok');
    case 'delete': if (await window.api.confirm(`Delete branch '${name}'?`, 'Only works if it is fully merged.', 'Delete')) act(() => window.api.gitRun(R, ['branch', '-d', name]), 'Branch deleted'); return;
  }
}

document.addEventListener('contextmenu', (e) => {
  if (!state.repo) return;
  const row = e.target.closest('.tree .row');
  if (row && row._ctx) {
    e.preventDefault();
    if (row._ctx.file && !row.classList.contains('selected')) row.click();
    row.classList.add('ctx'); fileMenu(row._ctx).finally(() => row.classList.remove('ctx'));
    return;
  }
  const h = e.target.closest('.hrow');
  if (h) { e.preventDefault(); h.classList.add('ctx'); commitMenu(h.dataset.hash).finally(() => h.classList.remove('ctx')); return; }
  const b = e.target.closest('.brow');
  if (b) { e.preventDefault(); b.classList.add('ctx'); branchMenu(b.dataset.name, b.dataset.remote === '1').finally(() => b.classList.remove('ctx')); }
});

// Tastenkürzel für die ausgewählte Datei (nicht beim Tippen in Eingabefeldern)
document.addEventListener('keydown', (e) => {
  if (!state.repo || e.target.closest('input, textarea')) return;
  const sel = state.selected;
  if (e.ctrlKey && e.shiftKey && e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); $('stageAll').click(); return; }
  if (!sel || !sel.path) return;
  const f = state.status.files.find(x => x.path === sel.path);
  if (!f) return;
  if (e.key === 'Enter') { e.preventDefault(); toggleStage([f.path], sel.staged); }
  else if (e.key === 'Delete' && !sel.staged) { e.preventDefault(); discard([f]); }
  else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c') { e.preventDefault(); window.api.copy(fullPath(f.path)); toast('Full path copied', 'ok'); }
  else if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'c' && !window.getSelection().toString()) { e.preventDefault(); window.api.copy(f.path); toast('Path copied', 'ok'); }
  else if (e.ctrlKey && e.shiftKey && e.altKey && e.key.toLowerCase() === 'o') { e.preventDefault(); window.api.openFile(state.repo, f.path); }
});

$('syncIcon').innerHTML = SYNC_ICONS.fetch;

// ---------- Token-Anzeige für Claude-Aufrufe ----------
const aiTotals = { tokens: 0, cost: 0, calls: 0 };
const fmtTok = (n) => n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
const fmtCost = (c) => '$' + (c < 0.01 ? c.toFixed(4) : c.toFixed(2));
function showUsage(kind, u) {
  const el = $('aiUsage'); if (!el || !u) return;
  aiTotals.tokens += u.total; aiTotals.cost += u.cost || 0; aiTotals.calls++;
  const input = u.input + u.cacheRead + u.cacheWrite;
  el.innerHTML = `<span class="au-last" title="${esc(kind)} · ${esc(u.model)}
Input: ${u.input.toLocaleString('en')} new + ${u.cacheRead.toLocaleString('en')} cached + ${u.cacheWrite.toLocaleString('en')} cache write
Output: ${u.output.toLocaleString('en')}
Time: ${(u.ms / 1000).toFixed(1)} s${u.cost != null ? '\nCost (API equivalent): ' + fmtCost(u.cost) : ''}">✦ ${esc(kind)}: <b>${fmtTok(u.total)}</b> tokens
      <span class="au-dim">(${fmtTok(input)} in · ${fmtTok(u.output)} out${u.cost != null ? ' · ' + fmtCost(u.cost) : ''})</span></span>
    <span class="au-total" title="All Claude calls since Commitly started">Session: ${fmtTok(aiTotals.tokens)} · ${aiTotals.calls} call${aiTotals.calls === 1 ? '' : 's'}</span>`;
  el.classList.remove('hidden'); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}
// ---------- Auto-Update ----------
let pendingUpdate = null;
async function checkUpdate(manual) {
  let r;
  try { r = await window.api.updateCheck(); } catch { return; }
  if (r.update) {
    pendingUpdate = r.update;
    $('updateText').textContent = `Update ${r.update.version}`;
    $('updateBtn').title = `Commitly ${r.update.version} is available (you have ${r.current}). Click to install and restart.`;
    $('updateBtn').classList.remove('hidden');
  } else if (manual) toast(r.error ? `${r.error}: ${r.dir}` : `Commitly ${r.current} is up to date`, r.error ? 'error' : 'ok');
}
$('updateBtn').onclick = async () => {
  if (!pendingUpdate) return;
  if (!(await window.api.confirm(`Install Commitly ${pendingUpdate.version} now?`, 'Commitly will close, update itself and start again in a few seconds.', 'Update & restart'))) return;
  $('updateText').textContent = 'Updating…'; $('updateBtn').classList.add('busy');
  try { await window.api.updateInstall(pendingUpdate.file); } catch (e) { toast(cleanErr(e), 'error'); $('updateBtn').classList.remove('busy'); }
};
setTimeout(() => checkUpdate(false), 3000);
setInterval(() => checkUpdate(false), 30 * 60000);

// Version + "Check for updates" im Panels-Menü
const _panelsClick2 = $('panelsBtn').onclick;
$('panelsBtn').onclick = async () => {
  _panelsClick2();
  const m = $('panelsMenu'); if (m.classList.contains('hidden')) return;
  const v = await window.api.version();
  const it = document.createElement('div'); it.className = 'dd-item'; it.innerHTML = '⬆&nbsp; Check for updates';
  it.onclick = () => { closeMenus(); checkUpdate(true); };
  const ver = document.createElement('div'); ver.className = 'dd-sub'; ver.style.padding = '4px 10px'; ver.textContent = `Commitly ${v}`;
  m.appendChild(document.createElement('div')).className = 'dd-sep'; m.appendChild(it); m.appendChild(ver);
};
