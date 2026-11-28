const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { createReadStream } = require('node:fs');
const { app, ipcMain, dialog, shell } = require('electron');
const { createPcmBuffer } = require('./pcm-buffer');

const audioTypes = { '.webm': 'audio/webm', '.wav': 'audio/wav' };
const wavBytesPerFrame = 6;
const maxWavData = 0xffffffff - 36;

function wavHeader(sampleRate, dataBytes = 0) {
  const bytes = Buffer.alloc(44);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(dataBytes + 36, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); // PCM
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * wavBytesPerFrame, 28);
  bytes.writeUInt16LE(wavBytesPerFrame, 32);
  bytes.writeUInt16LE(24, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(dataBytes, 40);
  return bytes;
}

function installRecordings({ getWindow, getBrowserPid, getFolder, setFolder }) {
  const playbackKey = randomUUID();
  let active = null;

  function allowedName(name) {
    return typeof name === 'string' && path.basename(name) === name
      && !/[<>:"/\\|?*\x00-\x1f]/.test(name)
      && Object.hasOwn(audioTypes, path.extname(name).toLowerCase());
  }

  async function recordingPath(name) {
    if (!allowedName(name)) throw new Error('녹음 파일 이름을 확인해 주세요.');
    const file = path.join(getFolder(), name);
    const info = await fs.lstat(file);
    if (!info.isFile()) throw new Error('녹음 파일을 찾지 못했습니다.');
    return { file, info };
  }

  async function list() {
    const folder = getFolder();
    try {
      const entries = await fs.readdir(folder, { withFileTypes: true });
      const names = entries.filter(entry => entry.isFile() && allowedName(entry.name));
      const files = [];
      for (let offset = 0; offset < names.length; offset += 12) {
        const batch = await Promise.all(names.slice(offset, offset + 12).map(async ({ name }) => {
          const info = await fs.stat(path.join(folder, name)).catch(() => null);
          return info && { name, size: info.size, modifiedAt: info.mtime.toISOString() };
        }));
        files.push(...batch.filter(Boolean));
      }
      return { folder, files: files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)) };
    } catch (error) {
      if (error.code === 'ENOENT') return { folder, files: [] };
      throw error;
    }
  }

  const authorize = (channel, handler) => {
    ipcMain.handle(`recording:${channel}`, async (event, ...args) => {
      if (event.sender !== getWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) {
        return { ok: false, error: '잘못된 녹음 요청입니다.' };
      }
      try {
        return { ok: true, value: await handler(...args) };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    });
  };

  function notify(channel, value) {
    const window = getWindow();
    if (window && !window.webContents.isDestroyed()) {
      window.webContents.send(`recording:${channel}`, value);
    }
  }

  function stopCapture(state) {
    if (state.captureStopped) return;
    state.captureStopped = true;
    state.pcm = null;
    const child = state.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (!child.stdin.destroyed) child.stdin.end();
    const cutoff = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 1500);
    cutoff.unref();
    child.once('close', () => clearTimeout(cutoff));
  }

  async function finish(state, save) {
    if (state.finish) return state.finish;
    stopCapture(state);
    state.finish = (async () => {
      let preserve = false;
      try {
        const writeError = await state.writes.then(() => null, error => error);
        if (!save || !state.bytes) return null;
        const header = wavHeader(state.sampleRate, state.bytes);
        preserve = true;
        await state.file.write(header, 0, header.length, 0);
        await state.file.close();
        const stamp = new Date();
        const local = new Date(stamp.getTime() - stamp.getTimezoneOffset() * 60000);
        const date = local.toISOString().slice(0, 23).replace('T', ' ').replace(/[:.]/g, '-');
        const name = `노래방 ${date}.wav`;
        try {
          await fs.rename(state.temp, path.join(state.folder, name));
        } catch {
          preserve = true;
          throw new Error(`파일 이름을 확정하지 못했습니다. 녹음 데이터는 다음 위치에 남아 있습니다. ${state.temp}`);
        }
        preserve = false;
        return { name, folder: state.folder, size: state.bytes + header.length, modifiedAt: stamp.toISOString(), partial: Boolean(writeError) };
      } finally {
        await state.file.close().catch(() => {});
        if (!preserve) await fs.unlink(state.temp).catch(() => {});
        if (active === state) active = null;
      }
    })();
    return state.finish;
  }

  authorize('list', list);
  authorize('choose-folder', async () => {
    if (active) throw new Error('녹음을 끝낸 뒤 폴더를 바꿔 주세요.');
    const { canceled, filePaths } = await dialog.showOpenDialog(getWindow(), {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: getFolder(),
    });
    if (!canceled && filePaths[0]) setFolder(filePaths[0]);
    return list();
  });
  authorize('rename', async (name, title) => {
    if (typeof title !== 'string') throw new Error('새 이름을 입력해 주세요.');
    if (!allowedName(name)) throw new Error('녹음 파일 이름을 확인해 주세요.');
    const stem = title.trim().replace(/\.(?:webm|wav)$/i, '').trim();
    if (!stem || stem.length > 120 || /[. ]$/.test(stem)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) {
      throw new Error('다른 파일 이름을 입력해 주세요.');
    }
    const next = stem + path.extname(name);
    if (!allowedName(next)) throw new Error('파일 이름에 사용할 수 없는 문자가 있습니다.');
    const { file } = await recordingPath(name);
    const destination = path.join(path.dirname(file), next);
    if (file.toLowerCase() !== destination.toLowerCase()) {
      const exists = await fs.lstat(destination).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (exists) throw new Error('같은 이름의 녹음 파일이 이미 있습니다.');
    }
    if (file !== destination) await fs.rename(file, destination);
    return { name: next, library: await list() };
  });
  authorize('trash', async name => {
    const { file } = await recordingPath(name);
    const confirm = await dialog.showMessageBox(getWindow(), {
      type: 'question', buttons: ['취소', '휴지통으로 보내기'], defaultId: 0, cancelId: 0,
      message: `“${name}”을(를) 휴지통으로 보낼까요?`,
    });
    if (confirm.response === 1) await shell.trashItem(file);
    return { removed: confirm.response === 1, library: await list() };
  });
  authorize('playback', async name => {
    await recordingPath(name);
    return `/recording/${playbackKey}/${encodeURIComponent(name)}`;
  });

  authorize('start', async sampleRate => {
    if (active) throw new Error('이미 녹음이 진행 중입니다.');
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
      throw new Error('녹음 장치의 샘플레이트를 확인해 주세요.');
    }
    const pid = getBrowserPid();
    if (!pid) throw new Error('가운데 유튜브가 열린 뒤 녹음을 시작해 주세요.');
    const mode = Number(process.getSystemVersion().split('.')[2]) >= 20348 ? 'process' : 'output';
    const folder = getFolder();
    const session = randomUUID();
    const temp = path.join(folder, `.recording-${session}.part`);
    const state = active = { session, folder, temp, sampleRate, writes: Promise.resolve(), bytes: 0, ready: false };
    try {
      await fs.mkdir(folder, { recursive: true });
      state.file = await fs.open(temp, 'wx');
      await state.file.writeFile(wavHeader(sampleRate));
      const filename = path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, 'build'), 'BackingCapture.exe');
      const child = state.child = spawn(filename, [mode === 'process' ? String(pid) : 'output'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.on('error', () => {});
      let carry = Buffer.alloc(0);
      child.stdout.on('data', bytes => {
        if (!state.pcm) return;
        const buffer = carry.length ? Buffer.concat([carry, bytes]) : bytes;
        const wholeFrames = buffer.length - buffer.length % 4;
        carry = buffer.subarray(wholeFrames);
        if (wholeFrames) state.pcm.push(buffer.subarray(0, wholeFrames));
      });
      const captureRate = await new Promise((resolve, reject) => {
        const fail = error => {
          clearTimeout(timeout);
          reject(error);
        };
        const timeout = setTimeout(() => fail(new Error('반주 연결 시간이 초과됐습니다.')), 6000);
        createInterface({ input: child.stderr }).on('line', line => {
          const ready = /^READY (\d+)$/.exec(line);
          if (!state.captureStopped && ready && Number(ready[1]) >= 8000 && Number(ready[1]) <= 384000) {
            clearTimeout(timeout);
            state.ready = true;
            const rate = Number(ready[1]);
            state.pcm = createPcmBuffer(rate);
            resolve(rate);
          } else {
            console.error('[BackingCapture]', line);
          }
        });
        child.once('error', () => fail(new Error('녹음 도우미를 시작할 수 없습니다.')));
        child.once('close', () => {
          if (!state.ready) fail(new Error(mode === 'process'
            ? 'Windows에서 유튜브 반주를 가져오지 못했습니다.'
            : 'Windows 기본 출력의 소리를 가져오지 못했습니다. 활성 출력 장치를 확인해 주세요.'));
          else if (!state.captureStopped) notify('backing-ended', null);
        });
      });
      return { mode, sampleRate: captureRate, session };
    } catch (error) {
      if (state.file) await finish(state, false);
      else if (active === state) active = null;
      throw error;
    }
  });

  authorize('read', session => active && active.session === session ? active.pcm?.pull() ?? null : null);
  authorize('stop-capture', session => {
    if (active && active.session === session) stopCapture(active);
  });

  authorize('write', async chunk => {
    const state = active;
    if (!state?.ready || state.finish) throw new Error('진행 중인 녹음이 없습니다.');
    if (!(chunk instanceof ArrayBuffer) || !chunk.byteLength || chunk.byteLength % wavBytesPerFrame || chunk.byteLength > 8 * 1024 * 1024) {
      throw new Error('녹음 데이터가 올바르지 않습니다.');
    }
    const bytes = Buffer.from(chunk);
    state.writes = state.writes.then(async () => {
      if (state.bytes + bytes.length > maxWavData) throw new Error('WAV 파일의 최대 크기에 도달했습니다.');
      await state.file.writeFile(bytes);
      state.bytes += bytes.length;
    });
    await state.writes;
  });

  authorize('finish', async save => {
    const result = active ? await finish(active, save === true) : null;
    return result || {};
  });

  async function serve(req, res) {
    const prefix = `/recording/${playbackKey}/`;
    if (!req.url.startsWith(prefix)) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return true;
    }
    try {
      const { file, info } = await recordingPath(decodeURIComponent(req.url.slice(prefix.length)));
      const range = req.headers.range;
      const headers = { 'Content-Type': audioTypes[path.extname(file).toLowerCase()], 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
      let start = 0;
      let end = info.size - 1;
      if (range) {
        const requested = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (requested) {
          start = Number(requested[1]);
          end = requested[2] ? Math.min(end, Number(requested[2])) : end;
        }
        if (!requested || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
          return true;
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
      }
      headers['Content-Length'] = end - start + 1;
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === 'HEAD' || !info.size) res.end();
      else {
        const stream = createReadStream(file, { start, end });
        res.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy()).pipe(res);
      }
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
    return true;
  }

  return { serve, isRecording: () => Boolean(active), abort: () => active && finish(active, false).catch(console.error) };
}

module.exports = { installRecordings };
