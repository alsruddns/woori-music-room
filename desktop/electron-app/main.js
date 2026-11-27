const { app, BrowserWindow, Menu, ipcMain, dialog, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createInterface } = require('node:readline');
const { installRecordings } = require('./recordings');

let win, chromeHost, server;
let browserReady = false;
let browserPid = null;
let library = { files: [], links: [] }, libraryFolder = '';
let recordingsFolder = path.join(app.getPath('documents'), '우리 집 노래방', '녹음');
let requestId = 0;
const pendingCommands = new Map();
const dataDir = path.join(app.getPath('userData'), 'library.json');
const allowedMedia = new Set(['.mp4','.m4v','.webm','.mov','.mkv','.avi','.mp3','.m4a','.wav','.flac','.ogg']);

function loadLibrary() {
  try {
    const data = JSON.parse(fs.readFileSync(dataDir, 'utf8'));
    library = { files: data.files || data.items || [], links: data.links || [] };
    libraryFolder = data.folder || '';
    if (typeof data.recordingsFolder === 'string' && path.isAbsolute(data.recordingsFolder)) {
      recordingsFolder = data.recordingsFolder;
    }
  } catch { library = { files: [], links: [] }; libraryFolder = ''; }
}
function saveLibrary() {
  fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  fs.writeFileSync(dataDir, JSON.stringify({ folder: libraryFolder, recordingsFolder, ...library }, null, 2), 'utf8');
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
const recordings = installRecordings({
  getWindow: () => win,
  getBrowserPid: () => browserPid,
  getFolder: () => recordingsFolder,
  setFolder: folder => { recordingsFolder = folder; saveLibrary(); },
});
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
      if (process.env.WOORI_CHROME_DIAGNOSTICS && info.message) console.log(info.message);
      if (info.ready) {
        browserReady = true;
        browserPid = Number.isInteger(info.pid) ? info.pid : null;
      }
      if (info.id) pendingCommands.get(info.id)?.(Boolean(info.ok));
      const url = info.url && safeYouTube(info.url);
      if (url && canonicalVideoUrl(url)) enrichAndSave(url).catch(console.error);
      if (info.error) failureReported = true;
      if (info.message) chromeStatus(info.message);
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
    browserReady = false;
    browserPid = null;
    for (const finish of pendingCommands.values()) finish(false);
    chromeHost = null;
    if (!failureReported) chromeStatus('Chrome 연결이 종료되었습니다. 노래방 앱을 다시 실행해 주세요.');
  });
}
function browserCommand(action, url) {
  if (!browserReady) return Promise.resolve(false);
  const id = ++requestId;
  return new Promise(resolve => {
    const finish = ok => {
      clearTimeout(timeout);
      pendingCommands.delete(id);
      resolve(ok);
    };
    const timeout = setTimeout(() => finish(false), 4000);
    pendingCommands.set(id, finish);
    if (!hostCommand({ id, action, url })) finish(false);
  });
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
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false,
    }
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
  win.on('close', event => {
    if (recordings.isRecording()) {
      event.preventDefault();
      chromeStatus('녹음을 끝내 저장한 뒤 노래방을 닫아 주세요.');
      return;
    }
    hostCommand({ action: 'quit' });
  });
  win.webContents.on('render-process-gone', () => recordings.abort());
  win.on('closed', () => { win = null; });
}
function startServer() {
  const assets = new Map([
    ['/', 'index.html'], ['/index.html', 'index.html'],
    ['/audio.js', 'audio.js'], ['/vocal-effects.js', 'vocal-effects.js'], ['/backing-worklet.js', 'backing-worklet.js'],
    ['/recording-panel.js', 'recording-panel.js'],
  ]);
  server = http.createServer(async (req, res) => {
    const asset = assets.get(req.url);
    if (asset) {
      const body = fs.readFileSync(path.join(__dirname, asset));
      const mime = asset.endsWith('.js') ? 'text/javascript' : 'text/html';
      res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Cache-Control': 'no-store' });
      res.end(body); return;
    }
    if (await recordings.serve(req, res)) return;
    res.writeHead(404); res.end('Not found');
  });
  server.listen(0, '127.0.0.1');
}
if (!app.requestSingleInstanceLock()) app.quit();
else app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});
app.whenReady().then(() => {
  if (!app.hasSingleInstanceLock()) return;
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
  return browserCommand('navigate', pathToFileURL(file).href);
});
ipcMain.handle('youtube:navigate', async (_e, value) => {
  const url = safeYouTube(value); if (!url) return false;
  return browserCommand('navigate', url);
});
ipcMain.handle('youtube:back', () => browserCommand('back'));
ipcMain.handle('youtube:forward', () => browserCommand('forward'));
ipcMain.handle('youtube:reload', () => browserCommand('reload'));
ipcMain.on('layout:video', (event, rect) => {
  if (event.sender !== win?.webContents || !rect || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]))) return;
  if (rect.width < 1 || rect.height < 1) return;
  const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor * win.webContents.getZoomFactor();
  const content = win.getContentBounds();
  const origin = screen.dipToScreenPoint({ x: content.x, y: content.y });
  const bounds = { ...rect, scale, screenX: origin.x, screenY: origin.y };
  if (!hostCommand({ action: 'resize', ...bounds })) startChrome(bounds);
});
ipcMain.on('chrome:close', () => hostCommand({ action: 'quit' }));
