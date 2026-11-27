const { app, BrowserWindow, Menu, ipcMain, dialog, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createInterface } = require('node:readline');

let win, chromeHost, server, debugPort, debugSocket, debugTarget;
let monitorTimer, library = { files: [], links: [] }, libraryFolder = '';
let requestId = 0;
const pendingCdp = new Map();
const lastAutoVideo = new Set();
const dataDir = path.join(app.getPath('userData'), 'library.json');
const allowedMedia = new Set(['.mp4','.m4v','.webm','.mov','.mkv','.avi','.mp3','.m4a','.wav','.flac','.ogg']);

function loadLibrary() {
  try {
    const data = JSON.parse(fs.readFileSync(dataDir, 'utf8'));
    library = { files: data.files || data.items || [], links: data.links || [] };
    libraryFolder = data.folder || '';
  } catch { library = { files: [], links: [] }; libraryFolder = ''; }
}
function saveLibrary() {
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  fs.writeFileSync(dataDir, JSON.stringify({ folder: libraryFolder, ...library }, null, 2), 'utf8');
}
function libraryState() { return { folder: libraryFolder, files: library.files, links: library.links }; }
function announceLibrary() { win?.webContents.send('library-changed', libraryState()); }
function entryFor(file) {
  const base = path.basename(file, path.extname(file));
  const split = base.lastIndexOf(' - ');
  return { path: file, title: split > -1 ? base.slice(0, split).trim() : base, artist: split > -1 ? base.slice(split + 3).trim() : '', filename: path.basename(file) };
}
function scanFolder(folder) {
  const found = [];
  const walk = dir => {
    let rows; try { rows = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const row of rows) {
      const full = path.join(dir, row.name);
      if (row.isDirectory()) walk(full);
      else if (allowedMedia.has(path.extname(row.name).toLowerCase())) found.push(entryFor(full));
    }
  };
  walk(folder); return found;
}
function safeYouTube(value) {
  let url; try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (!['youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','youtu.be','www.youtu.be'].includes(host)) return null;
  if (!['https:','http:'].includes(url.protocol)) return null;
  return url.href;
}
function videoIdFrom(value) {
  try { const u = new URL(value); return u.hostname.endsWith('youtu.be') ? u.pathname.slice(1).split('/')[0] : u.searchParams.get('v'); }
  catch { return null; }
}
function canonicalVideoUrl(value) {
  const id = videoIdFrom(value);
  return id ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : null;
}
function normalizeSongMetadata(rawTitle, author = '') {
  let title = String(rawTitle || '').replace(/\s+-\s+YouTube\s*$/i, '').trim();
  let artist = '';
  const tj = title.match(/^\[TJ(?:노래방| Karaoke)[^\]]*\]\s*(.*?)\s*[-–—]\s*(.*?)\s*\/\s*TJ(?: Karaoke)?/i);
  if (tj) { title = tj[1].trim(); artist = tj[2].trim(); }
  return { title, artist, author };
}
function addOrUpdateLink(url, metadata = {}, manual = false) {
  const canonical = canonicalVideoUrl(url);
  if (!canonical) return null;
  let item = library.links.find(x => canonicalVideoUrl(x.url) === canonical);
  if (!item) {
    item = { url: canonical, title: '', artist: '', createdAt: new Date().toISOString() };
    library.links.unshift(item);
  }
  if (metadata.title && (manual || !item.title)) item.title = String(metadata.title).trim();
  if (metadata.artist && (manual || !item.artist)) item.artist = String(metadata.artist).trim();
  item.lastPlayedAt = new Date().toISOString();
  saveLibrary();
  announceLibrary();
  return item;
}
function hostCommand(command) {
  if (chromeHost && !chromeHost.killed && chromeHost.stdin.writable) {
    chromeHost.stdin.write(JSON.stringify(command) + '\n');
    return true;
  }
  return false;
}
function chromeStatus(message) {
  win?.webContents.send('host-status', message);
}
function startChrome(rect) {
  const helperPath = app.isPackaged ? path.join(process.resourcesPath, 'ChromeHost.exe') : path.join(__dirname, 'build', 'ChromeHost.exe');
  if (!fs.existsSync(helperPath)) {
    chromeStatus('Chrome 연결 도우미가 없습니다. 다시 빌드해 주세요.');
    return;
  }
  const parentHwnd = win.getNativeWindowHandle().readBigUInt64LE(0).toString();
  const profilePath = path.join(app.getPath('userData'), 'ChromeProfile');
  chromeHost = spawn(helperPath, [parentHwnd, profilePath, 'https://www.youtube.com/', JSON.stringify(rect)], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let failureReported = false;
  chromeHost.stdin.on('error', () => {});
  createInterface({ input: chromeHost.stdout, crlfDelay: Infinity }).on('line', line => {
    try {
      const info = JSON.parse(line);
      if (info.port) startChromeMonitor(info.port);
      if (info.error) failureReported = true;
      chromeStatus(info.message);
    } catch (error) {
      console.error('[ChromeHost]', error.message);
    }
  });
  chromeHost.stderr.on('data', chunk => console.error('[ChromeHost]', chunk.toString()));
  chromeHost.on('error', error => {
    failureReported = true;
    chromeStatus(`Chrome 연결 도우미를 시작하지 못했습니다: ${error.message}`);
  });
  chromeHost.on('close', () => {
    if (monitorTimer) clearInterval(monitorTimer);
    debugPort = null;
    closeCdp();
    chromeHost = null;
    if (!failureReported) chromeStatus('Chrome 연결이 종료되었습니다. 노래방 앱을 다시 실행해 주세요.');
  });
}
function closeCdp() {
  if (debugSocket) { try { debugSocket.close(); } catch {} }
  debugSocket = null; debugTarget = null;
  for (const [, pending] of pendingCdp) pending.reject(new Error('Chrome 연결이 바뀌었습니다.'));
  pendingCdp.clear();
}
async function getChromeTargets() {
  if (!debugPort) return [];
  try {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1200) });
    return (await response.json()).filter(x => x.type === 'page');
  } catch { return []; }
}
async function ensureCdp() {
  const targets = await getChromeTargets();
  const target = targets.find(x => x.url && !x.url.startsWith('devtools://'));
  if (!target) return false;
  if (debugSocket?.readyState === WebSocket.OPEN && debugTarget === target.id) return true;
  closeCdp();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  debugSocket = ws; debugTarget = target.id;
  ws.addEventListener('message', event => {
    try {
      const data = JSON.parse(event.data);
      const pending = pendingCdp.get(data.id);
      if (pending) { pendingCdp.delete(data.id); data.error ? pending.reject(new Error(data.error.message)) : pending.resolve(data.result); }
    } catch {}
  });
  try { await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); setTimeout(() => reject(new Error('Chrome 연결 시간 초과')), 3000); }); }
  catch { closeCdp(); return false; }
  return true;
}
async function cdp(method, params = {}) {
  if (!await ensureCdp()) return false;
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    pendingCdp.set(id, { resolve, reject });
    debugSocket.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { const request = pendingCdp.get(id); if (request) { pendingCdp.delete(id); reject(new Error('Chrome 응답 시간 초과')); } }, 5000);
  });
}
async function moveHistory(delta) {
  const history = await cdp('Page.getNavigationHistory');
  if (!history || typeof history.currentIndex !== 'number') return false;
  const target = history.entries[history.currentIndex + delta];
  if (!target) return false;
  await cdp('Page.navigateToHistoryEntry', { entryId: target.id });
  return true;
}
async function enrichAndSave(url, title = '') {
  let metadata = normalizeSongMetadata(title);
  try {
    const response = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, { signal: AbortSignal.timeout(4500) });
    if (response.ok) {
      const data = await response.json();
      const fromOembed = normalizeSongMetadata(data.title, data.author_name);
      metadata = { title: fromOembed.title || metadata.title, artist: fromOembed.artist || metadata.artist, author: data.author_name || '' };
    }
  } catch {}
  addOrUpdateLink(url, metadata, false);
}
async function monitorChrome() {
  const targets = await getChromeTargets();
  for (const target of targets) {
    const canonical = canonicalVideoUrl(target.url || '');
    if (!canonical) continue;
    const id = videoIdFrom(canonical);
    if (lastAutoVideo.has(id)) continue;
    lastAutoVideo.add(id);
    enrichAndSave(canonical, target.title || '').catch(() => {});
  }
}
function startChromeMonitor(port) {
  debugPort = Number(port);
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = setInterval(() => monitorChrome().catch(() => {}), 1800);
  monitorChrome().catch(() => {});
}
function installKoreanMenu() {
  const template = [
    { label: '파일', submenu: [
      { label: '폴더에서 곡 불러오기…', click: () => win?.webContents.send('menu-action', 'folder') },
      { label: '파일에서 곡 추가…', click: () => win?.webContents.send('menu-action', 'files') },
      { type: 'separator' }, { label: '끝내기', role: 'quit' }
    ]},
    { label: '편집', submenu: [
      { label: '실행 취소', role: 'undo' }, { label: '다시 실행', role: 'redo' }, { type: 'separator' },
      { label: '잘라내기', role: 'cut' }, { label: '복사', role: 'copy' }, { label: '붙여넣기', role: 'paste' }, { label: '모두 선택', role: 'selectAll' }
    ]},
    { label: '보기', submenu: [
      { label: '새로고침', role: 'reload' }, { label: '강력 새로고침', role: 'forceReload' }, { type: 'separator' },
      { label: '확대', role: 'zoomIn' }, { label: '축소', role: 'zoomOut' }, { label: '기본 크기', role: 'resetZoom' }, { type: 'separator' },
      { label: '전체 화면', role: 'togglefullscreen' }
    ]},
    { label: '창', submenu: [{ label: '최소화', role: 'minimize' }, { label: '닫기', role: 'close' }] },
    { label: '도움말', submenu: [{ label: '사용 방법', click: () => win?.webContents.send('menu-action', 'help') }] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
function createWindow() {
  win = new BrowserWindow({
    width: 1600, height: 940, minWidth: 1120, minHeight: 700,
    backgroundColor: '#111214', title: '우리 집 노래방',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  installKoreanMenu();
  const localOrigin = `http://127.0.0.1:${server.address().port}/`;
  win.webContents.session.setPermissionRequestHandler((requestingContents, permission, callback, details) => {
    const local = requestingContents.getURL().startsWith(localOrigin);
    const audioOnly = Array.isArray(details?.mediaTypes) && details.mediaTypes.includes('audio') && !details.mediaTypes.includes('video');
    callback(permission === 'media' && local && audioOnly);
  });
  win.loadURL(localOrigin);
  win.on('resize', () => win.webContents.send('layout-needed'));
  win.on('move', () => win.webContents.send('layout-needed'));
  win.on('close', () => hostCommand({ action: 'quit' }));
  win.on('closed', () => { win = null; });
}
function startServer() {
  server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html); return;
    }
    res.writeHead(404); res.end('Not found');
  });
  server.listen(0, '127.0.0.1');
}
app.whenReady().then(() => {
  loadLibrary(); startServer(); server.on('listening', createWindow);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (server) server.close(); if (process.platform !== 'darwin') app.quit(); });

ipcMain.handle('library:get', () => libraryState());
ipcMain.handle('library:folder', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return libraryState();
  libraryFolder = result.filePaths[0]; library.files = scanFolder(libraryFolder); saveLibrary(); announceLibrary();
  return libraryState();
});
ipcMain.handle('library:add-files', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openFile','multiSelections'], filters: [{ name: '미디어 파일', extensions: [...allowedMedia].map(x => x.slice(1)) }] });
  if (!result.canceled) {
    const known = new Set(library.files.map(x => x.path));
    for (const file of result.filePaths) if (!known.has(file)) library.files.push(entryFor(file));
    saveLibrary(); announceLibrary();
  }
  return libraryState();
});
ipcMain.handle('library:save-link', (_e, url, title, artist) => {
  const safe = safeYouTube(url); if (!safe || !videoIdFrom(safe)) return { ok: false, library: libraryState() };
  addOrUpdateLink(safe, { title, artist }, true); return { ok: true, library: libraryState() };
});
ipcMain.handle('library:edit', (_e, kind, key, title, artist, url) => {
  const list = kind === 'link' ? library.links : library.files;
  const item = list.find(x => (kind === 'link' ? x.url : x.path) === key);
  if (item) {
    item.title = String(title || '').trim(); item.artist = String(artist || '').trim();
    if (kind === 'link') { const safe = safeYouTube(url); if (safe && videoIdFrom(safe)) item.url = canonicalVideoUrl(safe); }
    saveLibrary(); announceLibrary();
  }
  return libraryState();
});
ipcMain.handle('media:play', async (_e, file) => {
  if (!file || !fs.existsSync(file) || !allowedMedia.has(path.extname(file).toLowerCase())) return false;
  return !!await cdp('Page.navigate', { url: pathToFileURL(file).href });
});
ipcMain.handle('youtube:navigate', async (_e, value) => {
  const url = safeYouTube(value); if (!url) return false;
  try {
    const result = await cdp('Page.navigate', { url });
    return Boolean(result && !result.errorText);
  } catch { return false; }
});
ipcMain.handle('youtube:back', async () => { try { return await moveHistory(-1); } catch { return false; } });
ipcMain.handle('youtube:forward', async () => { try { return await moveHistory(1); } catch { return false; } });
ipcMain.handle('youtube:reload', async () => { try { return Boolean(await cdp('Page.reload', { ignoreCache: true })); } catch { return false; } });
ipcMain.on('layout:video', (event, rect) => {
  if (event.sender !== win?.webContents || !rect || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]))) return;
  if (rect.width < 1 || rect.height < 1) return;
  const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor * win.webContents.getZoomFactor();
  if (!hostCommand({ action: 'resize', ...rect, scale })) startChrome({ ...rect, scale });
});
ipcMain.on('chrome:close', () => hostCommand({ action: 'quit' }));
