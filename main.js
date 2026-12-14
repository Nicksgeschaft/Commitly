const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, '')); }
  catch { return { recent: [], fetchMinutes: 5 }; }
}
function saveSettings(s) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}

function git(cwd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, ...opts },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout);
      });
  });
}

function parseStatus(out) {
  const parts = out.split('\0');
  const res = { branch: '', upstream: '', ahead: 0, behind: 0, files: [] };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const m = p.slice(3).replace(/^(No commits yet on |Initial commit on )/, '');
      const bm = m.match(/^(.*?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/);
      if (bm) {
        res.branch = bm[1]; res.upstream = bm[2] || '';
        const info = bm[3] || '';
        const a = info.match(/ahead (\d+)/); const b = info.match(/behind (\d+)/);
        res.ahead = a ? +a[1] : 0; res.behind = b ? +b[1] : 0;
      }
      continue;
    }
    const x = p[0], y = p[1], file = p.slice(3);
    let orig = null;
    if (x === 'R' || x === 'C') { orig = parts[++i]; }
    res.files.push({ x, y, path: file, orig });
  }
  return res;
}

let win;
function createWindow() {
  win = new BrowserWindow({
    width: 1300, height: 820, minWidth: 900, minHeight: 560,
    backgroundColor: '#0b0d12', icon: path.join(__dirname, 'assets', 'icon.png'), title: 'Commitly',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0d12', symbolColor: '#c9d1d9', height: 48 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Absturz der Oberfläche: automatisch neu laden statt Blackscreen
  win.webContents.on('render-process-gone', (_e, d) => {
    if (d.reason !== 'clean-exit') setTimeout(() => win && !win.isDestroyed() && win.reload(), 300);
  });
  win.on('unresponsive', async () => {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Reload', 'Wait'], defaultId: 0, cancelId: 1,
      message: 'Commitly is not responding', detail: 'Reload the window? Your files are not affected.' });
    if (r.response === 0) win.webContents.forcefullyCrashRenderer();
  });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

ipcMain.handle('settings:get', () => loadSettings());
ipcMain.handle('settings:set', (_e, patch) => { saveSettings({ ...loadSettings(), ...patch }); return true; });

ipcMain.handle('repo:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return r.filePaths[0];
});

ipcMain.handle('repo:open', async (_e, dir) => {
  const top = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
  const s = loadSettings();
  const norm = path.normalize(top);
  s.recent = [norm, ...(s.recent || []).filter(r => r !== norm)].slice(0, 12);
  saveSettings(s);
  return norm;
});

ipcMain.handle('repo:status', async (_e, dir) =>
  parseStatus(await git(dir, ['status', '--porcelain=v1', '-z', '-b', '-uall'])));

ipcMain.handle('repo:branches', async (_e, dir) => {
  const out = await git(dir, ['branch', '--format=%(refname:short)']);
  return out.split('\n').map(s => s.trim()).filter(Boolean);
});

ipcMain.handle('repo:log', async (_e, dir) => {
  try {
    const out = await git(dir, ['log', '-40', '--pretty=format:%h%x1f%s%x1f%an%x1f%ar']);
    return out.split('\n').filter(Boolean).map(l => { const [hash, subject, author, when] = l.split('\x1f'); return { hash, subject, author, when }; });
  } catch { return []; }
});

// Diffs werden auf maxLines Zeilen gekürzt, damit riesige Unity-Szenen das Fenster nicht abschießen.
// Rückgabe: { text, totalLines, shownLines, bytes }
function capLines(text, maxLines) {
  let idx = 0, n = 0;
  while (n < maxLines) { const j = text.indexOf('\n', idx); if (j === -1) { idx = text.length; break; } idx = j + 1; n++; }
  let total = n;
  if (idx < text.length) { total = n; for (let k = idx; k < text.length; k++) if (text.charCodeAt(k) === 10) total++; total++; }
  return { text: text.slice(0, idx), totalLines: total, shownLines: n, bytes: text.length, truncated: idx < text.length };
}
ipcMain.handle('repo:diff', async (_e, dir, file, staged, untracked, maxLines = 3000) => {
  if (untracked) {
    try {
      const full = path.join(dir, file);
      const st = fs.statSync(full);
      if (st.isDirectory()) return { text: '', note: 'Folder' };
      const fd = fs.openSync(full, 'r'), buf = Buffer.alloc(Math.min(st.size, 4 * 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      if (buf.includes(0)) return { text: '', note: 'Binary file' };
      const r = capLines(buf.toString('utf8').split('\n').map(l => '+' + l).join('\n'), maxLines);
      r.text = '@@ new file @@\n' + r.text;
      if (st.size > buf.length) { r.truncated = true; r.bytes = st.size; }
      return r;
    } catch (e) { return { text: '', note: String(e.message) }; }
  }
  const args = ['diff', '--no-color', '-U3'];
  if (staged) args.push('--cached');
  args.push('--', file);
  return capLines(await git(dir, args, { maxBuffer: 512 * 1024 * 1024 }), maxLines);
});

// Günstige Signatur, um zu erkennen, ob sich ein Diff geändert hat (ohne ihn neu zu laden)
ipcMain.handle('repo:fileSig', async (_e, dir, file, staged) => {
  try {
    if (staged) return await git(dir, ['diff', '--cached', '--raw', '--', file]);
    const st = fs.statSync(path.join(dir, file));
    return `${st.size}:${st.mtimeMs}`;
  } catch { return 'gone'; }
});
ipcMain.handle('repo:openFile', (_e, dir, file) => shell.openPath(path.join(dir, file)));

ipcMain.handle('repo:stage', (_e, dir, files) => git(dir, ['add', '-A', '--', ...files]));
ipcMain.handle('repo:unstage', async (_e, dir, files) => {
  try { return await git(dir, ['restore', '--staged', '--', ...files]); }
  catch { return git(dir, ['rm', '--cached', '-r', '-q', '--', ...files]); }
});
ipcMain.handle('repo:discard', async (_e, dir, files, untracked) => {
  const r = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Discard', 'Cancel'], defaultId: 1, cancelId: 1,
    message: `Discard changes in ${files.length} file(s)?`, detail: 'This cannot be undone.'
  });
  if (r.response !== 0) return false;
  if (untracked.length) await git(dir, ['clean', '-f', '--', ...untracked]);
  const tracked = files.filter(f => !untracked.includes(f));
  if (tracked.length) await git(dir, ['checkout', '--', ...tracked]);
  return true;
});

ipcMain.handle('repo:commit', (_e, dir, msg, amend) => {
  const args = ['commit', '-F', '-'];
  if (amend) args.push('--amend');
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { cwd: dir });
    let err = '', out = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', c => c === 0 ? resolve(out) : reject(new Error(err.trim() || out.trim())));
    p.stdin.end(msg);
  });
});

ipcMain.handle('repo:fetch', (_e, dir) => git(dir, ['fetch', '--all', '--prune']));
ipcMain.handle('repo:pull', (_e, dir) => git(dir, ['pull', '--ff-only']));
ipcMain.handle('repo:push', async (_e, dir, branch, hasUpstream) =>
  hasUpstream ? git(dir, ['push']) : git(dir, ['push', '-u', 'origin', branch]));
ipcMain.handle('repo:checkout', (_e, dir, branch) => git(dir, ['checkout', branch]));
ipcMain.handle('repo:newBranch', (_e, dir, name) => git(dir, ['checkout', '-b', name]));
ipcMain.handle('repo:reveal', (_e, dir) => shell.openPath(dir));

// ---- Claude (über Claude Code CLI, liest den Prompt von stdin) ----
const MAX_DIFF = 120000;
// Ruft Claude Code auf und liefert { text, usage } – usage enthält Tokens, Kosten und Dauer
// Schlanker Aufruf: keine Tools, keine MCP-Server, eigener kurzer System-Prompt → ~1k statt ~40k Tokens Grundlast
function runClaude(prompt, model, system) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config',
      '--system-prompt', system || 'You are a concise assistant inside a git client. Output only what is asked.',
      ...(model ? ['--model', model] : [])];
    let p;
    try { p = spawn('claude', args, { windowsHide: true }); }
    catch (e) { return reject(new Error('Claude CLI not found: ' + e.message)); }
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('error', e => reject(new Error('Claude CLI not found: ' + e.message)));
    p.on('close', c => {
      let j = null;
      try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop()); } catch {}
      if (!j) return c === 0 ? resolve({ text: out.trim(), usage: null }) : reject(new Error(err.trim() || `claude exit ${c}`));
      if (j.is_error) return reject(new Error(String(j.result || err.trim() || 'Claude error')));
      const u = j.usage || {};
      const usage = {
        input: (u.input_tokens || 0), cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
        output: u.output_tokens || 0, cost: j.total_cost_usd ?? j.cost_usd ?? null, ms: j.duration_ms || 0,
        model: Object.keys(j.modelUsage || {})[0] || model || '',
      };
      usage.total = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
      resolve({ text: String(j.result || '').trim(), usage });
    });
    p.stdin.end(prompt);
  });
}
async function stagedDiff(dir) {
  let d = await git(dir, ['diff', '--cached', '--no-color', '-U3']);
  if (!d.trim()) throw new Error('No staged changes.');
  if (d.length > MAX_DIFF) d = d.slice(0, MAX_DIFF) + '\n…(diff truncated)';
  return d;
}

ipcMain.handle('claude:suggest', async (_e, dir) => {
  const diff = await stagedDiff(dir);
  let recent = '';
  try { recent = await git(dir, ['log', '-10', '--pretty=format:%s']); } catch {}
  const prompt = `Write a git commit message for the following staged changes.
Rules:
- ONE line only, ideally under 50 characters, never more than 65. Short and punchy.
- Imperative mood ("Fix", "Add", "Tweak"), name the main thing that changed, skip details.
- No body, no bullet points, no trailing period.
- Match the language and ticket-prefix style of the recent commits below (e.g. "PO-1234 …"), if they use one.
- Output ONLY that line, no quotes, no code fence, no explanation.

Recent commits:
${recent || '(none)'}

Diff:
${diff}`;
  return runClaude(prompt, 'haiku', 'You write short, punchy git commit messages. Output only the message line.');
});

ipcMain.handle('claude:review', async (_e, dir) => {
  const diff = await stagedDiff(dir);
  const prompt = `Review the following staged git changes before they are committed. Answer in English, concisely, in Markdown.
Structure:
## Verdict
One sentence: ready to commit or not.
## Issues
Real bugs and things staged by accident (debug output, secrets, commented-out code, conflict markers, large binaries), with file and line. If none: "None found."
## Suggestions
At most 3 minor improvements, only if truly relevant.

Diff:
${diff}`;
  return runClaude(prompt, undefined, 'You are a careful senior code reviewer inside a git client. Be concise and concrete.');
});

// ---- Branches, graph, search, commit details ----
const RS = '\x1e', US = '\x1f';

ipcMain.handle('repo:branchList', async (_e, dir) => {
  const out = await git(dir, ['for-each-ref', '--sort=-committerdate',
    '--format=%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(authorname)%1f%(committerdate:relative)%1f%(subject)%1f%(HEAD)%1f%(upstream:track)',
    'refs/heads', 'refs/remotes']);
  return out.split('\n').filter(Boolean).map(l => {
    const [ref, name, hash, author, when, subject, head, track] = l.split(US);
    return { remote: ref.startsWith('refs/remotes/'), name, hash, author, when, subject, current: head === '*', track };
  }).filter(b => !b.name.endsWith('/HEAD') && b.name !== 'origin');
});

const LOG_FMT = '%H%x1f%h%x1f%P%x1f%an%x1f%ar%x1f%at%x1f%D%x1f%s%x1e';
function parseLog(out) {
  return out.split(RS).map(s => s.replace(/^\n/, '')).filter(Boolean).map(r => {
    const [hash, short, parents, author, when, at, refs, subject] = r.split(US);
    return { hash, short, parents: parents ? parents.split(' ') : [], author, when, at: +at, refs, subject };
  });
}

ipcMain.handle('repo:graph', async (_e, dir, limit = 600) => {
  try { return parseLog(await git(dir, ['log', '--all', '--topo-order', '-n', String(limit), '--format=' + LOG_FMT])); }
  catch { return []; }
});

const norm = (s) => s.toLowerCase().replace(/[\s_\-.]/g, '');

ipcMain.handle('repo:search', async (_e, dir, mode, term) => {
  term = term.trim();
  if (!term) return { commits: [] };
  if (mode === 'message') {
    const args = ['log', '--all', '-n', '400', '-i', '--format=' + LOG_FMT];
    const byMsg = parseLog(await git(dir, [...args, '--grep=' + term, '--fixed-strings']));
    let byHash = [];
    if (/^[0-9a-f]{4,40}$/i.test(term)) { try { byHash = parseLog(await git(dir, ['log', '-n', '1', '--format=' + LOG_FMT, term])); } catch {} }
    return { commits: [...byHash, ...byMsg.filter(c => !byHash.some(h => h.hash === c.hash))] };
  }
  if (mode === 'author') {
    return { commits: parseLog(await git(dir, ['log', '--all', '-n', '400', '-i', '--author=' + term, '--fixed-strings', '--format=' + LOG_FMT])) };
  }
  // path: Dateien/Ordner/Objekte – wer hat zuletzt daran gearbeitet?
  const out = await git(dir, ['log', '--all', '-n', '6000', '--name-only', '--format=' + RS + '%H%x1f%h%x1f%P%x1f%an%x1f%ar%x1f%at%x1f%D%x1f%s']);
  const t = norm(term);
  const commits = [], people = new Map(), files = new Set();
  for (const rec of out.split(RS)) {
    if (!rec.trim()) continue;
    const lines = rec.split('\n');
    const [hash, short, parents, author, when, at, refs, subject] = lines[0].split(US);
    const matched = lines.slice(1).filter(f => f && norm(f).includes(t));
    if (!matched.length) continue;
    matched.forEach(f => files.add(f));
    if (commits.length < 400) commits.push({ hash, short, parents: parents ? parents.split(' ') : [], author, when, at: +at, refs, subject, files: matched });
    const p = people.get(author) || { author, count: 0, lastAt: 0, lastWhen: '' };
    p.count++;
    if (+at > p.lastAt) { p.lastAt = +at; p.lastWhen = when; }
    people.set(author, p);
  }
  return { commits, contributors: [...people.values()].sort((a, b) => b.lastAt - a.lastAt), fileCount: files.size };
});

ipcMain.handle('repo:show', async (_e, dir, hash) => {
  const head = await git(dir, ['show', '-s', '--format=%H%x1f%an%x1f%ae%x1f%ad%x1f%P%x1f%B', '--date=format:%Y-%m-%d %H:%M', hash]);
  const [full, author, email, date, parents, body] = head.split(US);
  let patch = await git(dir, ['show', '--format=', '--no-color', '--diff-merges=first-parent', '-U3', hash]);
  const capped = capLines(patch, 6000); patch = capped.text + (capped.truncated ? `\n\\ … diff truncated: showing ${capped.shownLines.toLocaleString('en')} of ${capped.totalLines.toLocaleString('en')} lines` : '');
  const ns = await git(dir, ['show', '--format=', '--name-status', '--no-renames', '--diff-merges=first-parent', hash]);
  const files = ns.split('\n').filter(Boolean).map(l => { const [st, ...rest] = l.split('\t'); return { x: st[0], path: rest[rest.length - 1] }; });
  return { hash: full, author, email, date, parents: parents.split(' ').filter(Boolean), message: body.trim(), patch, files, truncated: capped.truncated };
});

ipcMain.handle('repo:switch', async (_e, dir, name, remote) => {
  if (!remote) return git(dir, ['switch', name]);
  const local = name.replace(/^[^/]+\//, '');
  try { return await git(dir, ['switch', local]); }
  catch { return git(dir, ['switch', '-c', local, '--track', name]); }
});

// ---- Kontextmenüs (nativ) und Aktionen dafür ----
// items: [{ id, label, accelerator, enabled, type: 'separator', submenu: [...] }] → Promise<id | null>
ipcMain.handle('menu:show', (e, items) => new Promise(resolve => {
  let chosen = null;
  const build = (list) => list.map(it => it.type === 'separator' ? { type: 'separator' } : {
    label: it.label, accelerator: it.accelerator, registerAccelerator: false, enabled: it.enabled !== false,
    submenu: it.submenu ? build(it.submenu) : undefined,
    click: it.submenu ? undefined : () => { chosen = it.id; },
  });
  Menu.buildFromTemplate(build(items)).popup({ window: BrowserWindow.fromWebContents(e.sender), callback: () => setTimeout(() => resolve(chosen), 0) });
}));

ipcMain.handle('clip:write', (_e, text) => { clipboard.writeText(text); return true; });
ipcMain.handle('repo:showInFolder', (_e, dir, file) => {
  const full = path.join(dir, file);
  if (fs.existsSync(full)) shell.showItemInFolder(full); else shell.openPath(path.dirname(full));
});
ipcMain.handle('repo:ignore', (_e, dir, pattern) => {
  const gi = path.join(dir, '.gitignore');
  let cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (cur.split(/\r?\n/).includes(pattern)) return false;
  fs.writeFileSync(gi, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + pattern + '\n');
  return true;
});
ipcMain.handle('repo:stashFiles', (_e, dir, files, msg) => git(dir, ['stash', 'push', '-u', '-m', msg || 'Commitly stash', '--', ...files]));
ipcMain.handle('repo:savePatch', async (_e, dir, files, staged) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: (files.length === 1 ? path.basename(files[0]) : 'changes') + '.patch', filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }] });
  if (r.canceled || !r.filePath) return false;
  const args = ['diff', '--binary', '--no-color']; if (staged) args.push('--cached');
  fs.writeFileSync(r.filePath, await git(dir, [...args, '--', ...files], { maxBuffer: 512 * 1024 * 1024 }));
  return r.filePath;
});
ipcMain.handle('repo:confirm', async (_e, message, detail, okLabel) => {
  const r = await dialog.showMessageBox(win, { type: 'question', buttons: [okLabel || 'OK', 'Cancel'], defaultId: 0, cancelId: 1, message, detail });
  return r.response === 0;
});
ipcMain.handle('repo:run', (_e, dir, args) => {
  // Nur eine feste Liste von Git-Befehlen ist aus dem Kontextmenü erlaubt
  const allowed = ['cherry-pick', 'revert', 'branch', 'merge', 'switch', 'tag', 'stash', 'push'];
  if (!allowed.includes(args[0])) throw new Error('Command not allowed: ' + args[0]);
  return git(dir, args);
});

// ---- Streaming-Suche: Ergebnisse kommen nach und nach, neueste zuerst; pausier- und abbrechbar ----
const searches = new Map();
let searchSeq = 0;
// "Holder Enemies" / "HolderEnemies" / "holder_enemies" → Wörter → Git-Glob *holder*enemies*
function termToGlob(term) {
  const words = term.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_\-.\/\\]+/).filter(Boolean)
    .map(w => w.replace(/[*?\[\]]/g, ''));
  return '*' + words.join('*') + '*';
}
ipcMain.handle('search:start', (e, dir, mode, term) => {
  const id = ++searchSeq;
  const fmt = '--format=' + RS + '%H%x1f%h%x1f%P%x1f%an%x1f%ar%x1f%at%x1f%D%x1f%s';
  let args = ['log', '--all', '--no-renames', fmt]; // ohne --date-order: Git liefert sofort, neueste zuerst
  if (mode === 'message') {
    if (/^[0-9a-f]{4,40}$/i.test(term)) args.push('--grep=' + term, '-i', '--fixed-strings');
    else args.push('--grep=' + term, '-i', '--fixed-strings');
  } else if (mode === 'author') {
    args.push('--author=' + term, '-i', '--fixed-strings');
  } else {
    const g = termToGlob(term);
    // Pathspec-Filter: Git prüft nur passende Pfade → viel schneller als alle Dateien zu listen
    args.push('--name-only', '--', `:(icase,glob)**/${g}`, `:(icase,glob)**/${g}/**`);
  }
  const p = spawn('git', args, { cwd: dir, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, windowsHide: true });
  const s = { p, buf: '', batch: [], count: 0, timer: null, paused: false };
  searches.set(id, s);
  const send = (ch, payload) => { if (!e.sender.isDestroyed()) e.sender.send(ch, id, payload); };
  const flush = () => { if (s.batch.length) { send('search:chunk', s.batch); s.batch = []; } };
  s.timer = setInterval(flush, 120);
  const handle = (rec) => {
    if (!rec.trim()) return;
    const lines = rec.split('\n');
    const [hash, short, parents, author, when, at, refs, subject] = lines[0].split(US);
    if (!hash) return;
    const c = { hash, short, parents: parents ? parents.split(' ') : [], author, when, at: +at, refs, subject };
    if (mode === 'path') c.files = lines.slice(1).filter(Boolean);
    s.batch.push(c); s.count++;
    if (s.batch.length >= 60) flush();
  };
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', d => {
    s.buf += d;
    const parts = s.buf.split(RS);
    s.buf = parts.pop();
    parts.forEach(handle);
  });
  let err = '';
  p.stderr.on('data', d => err += d);
  p.on('close', (code) => {
    handle(s.buf); flush(); clearInterval(s.timer); searches.delete(id);
    send('search:done', { count: s.count, cancelled: s.cancelled, error: code && !s.cancelled ? err.trim() : '' });
  });
  return id;
});
ipcMain.handle('search:pause', (_e, id) => { const s = searches.get(id); if (s) { s.p.stdout.pause(); s.paused = true; } return !!s; });
ipcMain.handle('search:resume', (_e, id) => { const s = searches.get(id); if (s) { s.p.stdout.resume(); s.paused = false; } return !!s; });
ipcMain.handle('search:cancel', (_e, id) => { const s = searches.get(id); if (s) { s.cancelled = true; s.p.stdout.resume(); s.p.kill(); } return !!s; });

ipcMain.handle('repo:showFile', async (_e, dir, hash, file, maxLines = 3000) =>
  capLines(await git(dir, ['show', '--format=', '--no-color', '--diff-merges=first-parent', '-U3', hash, '--', file], { maxBuffer: 512 * 1024 * 1024 }), maxLines));
// ---- Auto-Update über einen freigegebenen Ordner (Standard: T:\Cwertetschka Nick) ----
const DEFAULT_UPDATE_DIR = 'T:\\Cwertetschka Nick';
const verNum = (v) => v.split('.').map(n => parseInt(n, 10) || 0);
const newer = (a, b) => { const x = verNum(a), y = verNum(b); for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i]; } return false; };
ipcMain.handle('update:check', () => {
  const dir = loadSettings().updateDir || DEFAULT_UPDATE_DIR;
  const current = require('./package.json').version;
  let best = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^Commitly Setup (\d+\.\d+\.\d+)\.exe$/i);
      if (m && (!best || newer(m[1], best.version))) best = { version: m[1], file: path.join(dir, f) };
    }
  } catch { return { current, dir, error: 'Update folder not reachable' }; }
  return { current, dir, update: best && newer(best.version, current) ? best : null };
});
ipcMain.handle('update:install', async (_e, file) => {
  // Erst lokal kopieren (Netzlaufwerk kann beim Installieren wegbrechen), dann still installieren und neu starten
  const local = path.join(app.getPath('temp'), path.basename(file));
  await fs.promises.copyFile(file, local);
  spawn(local, ['/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  setTimeout(() => app.quit(), 400);
  return true;
});
ipcMain.handle('app:version', () => require('./package.json').version);
