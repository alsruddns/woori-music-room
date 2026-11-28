(() => {
  const $ = id => document.getElementById(id);
  const api = window.woori.recordings;
  const audio = window.karaokeAudio;
  const button = $('recordButton');
  const player = $('recordingPlayer');
  const formatter = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });

  let library = { files: [], folder: '' };
  let selected = '';
  let playing = '';
  let phase = 'idle';
  let capture = null;
  let backingEnded = false;
  let timer;
  let listRevision = 0;
  const pageSize = 64;
  let visibleRows = pageSize;
  const maxPendingBytes = 8 * 1024 * 1024;

  async function value(request) {
    const result = await request;
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }

  function status(message, error = false) {
    $('appStatus').textContent = message;
    $('appStatus').classList.toggle('error', error);
  }

  function stopPlayback() {
    if (!playing) return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.classList.add('hidden');
    playing = '';
  }

  function showList(next, reset = true) {
    listRevision++;
    library = next;
    if (reset) visibleRows = pageSize;
    if (!library.files.some(file => file.name === selected)) selected = '';
    $('recordingFolder').textContent = library.folder;
    $('recordingFolder').title = library.folder;
    $('recordEmpty').classList.toggle('hidden', library.files.length > 0);
    $('renameRecording').disabled = !selected;
    $('trashRecording').disabled = !selected;
    $('moreRecordings').classList.toggle('hidden', visibleRows >= library.files.length);
    $('recordingList').replaceChildren(...library.files.slice(0, visibleRows).map(file => {
      const item = document.createElement('li');
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'recording-item';
      play.classList.toggle('active', file.name === selected);
      play.textContent = file.name.replace(/\.(?:webm|wav)$/i, '');
      play.title = file.name;
      const time = document.createElement('small');
      time.textContent = formatter.format(new Date(file.modifiedAt));
      play.append(time);
      item.append(play);
      play.addEventListener('click', () => playRecording(file.name));
      return item;
    }));
  }

  async function refreshList() {
    const revision = listRevision;
    const next = await value(api.list());
    if (revision === listRevision) showList(next, false);
  }

  $('moreRecordings').addEventListener('click', () => {
    visibleRows += pageSize;
    showList(library, false);
  });

  async function playRecording(name) {
    try {
      if (phase !== 'idle') throw new Error('녹음을 끝낸 뒤 녹음 파일을 재생해 주세요.');
      const src = await value(api.playback(name));
      selected = playing = name;
      for (const entry of $('recordingList').querySelectorAll('.recording-item')) {
        entry.classList.toggle('active', entry.title === name);
      }
      $('renameRecording').disabled = $('trashRecording').disabled = false;
      $('recordNameForm').classList.add('hidden');
      player.src = src;
      player.classList.remove('hidden');
      await player.play();
      status(`녹음 재생 · ${name}`);
    } catch (error) {
      status(error.message, true);
    }
  }

  function switchTab(showRecordings) {
    $('recordingLibrary').classList.toggle('hidden', !showRecordings);
    $('songLibrary').classList.toggle('hidden', showRecordings);
    $('recordingTab').classList.toggle('active', showRecordings);
    if (showRecordings) {
      $('linkTab').classList.remove('active');
      $('fileTab').classList.remove('active');
    }
  }

  $('recordingTab').addEventListener('click', async () => {
    switchTab(true);
    try { await refreshList(); } catch (error) { status(error.message, true); }
  });
  $('linkTab').addEventListener('click', () => switchTab(false));
  $('fileTab').addEventListener('click', () => switchTab(false));

  $('chooseRecordingFolder').addEventListener('click', async () => {
    try {
      const next = await value(api.chooseFolder());
      if (next.folder !== library.folder) {
        selected = '';
        stopPlayback();
        $('recordNameForm').classList.add('hidden');
      }
      showList(next);
    } catch (error) {
      status(error.message, true);
    }
  });

  $('renameRecording').addEventListener('click', () => {
    if (!selected) return;
    $('recordNameForm').classList.remove('hidden');
    $('recordName').value = selected.replace(/\.(?:webm|wav)$/i, '');
    $('recordName').select();
  });
  $('cancelRecordName').addEventListener('click', () => $('recordNameForm').classList.add('hidden'));
  $('recordNameForm').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      if (selected === playing) stopPlayback();
      const changed = await value(api.rename(selected, $('recordName').value));
      selected = changed.name;
      showList(changed.library);
      $('recordNameForm').classList.add('hidden');
      status(`녹음 이름을 변경했습니다 · ${changed.name}`);
    } catch (error) {
      status(error.message, true);
    }
  });

  $('trashRecording').addEventListener('click', async () => {
    try {
      if (selected === playing) stopPlayback();
      const result = await value(api.trash(selected));
      if (result.removed) {
        selected = '';
        $('recordNameForm').classList.add('hidden');
        status('녹음을 휴지통으로 보냈습니다.');
      }
      showList(result.library);
    } catch (error) {
      status(error.message, true);
    }
  });

  function setPhase(next) {
    phase = next;
    button.disabled = next === 'starting' || next === 'stopping';
    $('chooseRecordingFolder').disabled = next !== 'idle';
    $('recordTiming').disabled = next !== 'idle';
    button.classList.toggle('recording', next === 'recording');
    button.textContent = {
      idle: '● 녹음 시작', starting: '녹음 준비 중', recording: '■ 녹음 종료 및 저장', stopping: '저장 중',
    }[next];
  }

  function stopRecording(reason = '') {
    if (phase !== 'recording' || !capture) return;
    setPhase('stopping');
    capture.note = reason;
    clearInterval(timer);
    capture.stopMix();
  }

  async function saveRecording(current) {
    clearInterval(timer);
    setPhase('stopping');
    current.mix.close();
    let saved = false;
    try {
      await current.writes;
      const completed = await value(api.finish(true));
      if (!completed.name) throw current.failure || new Error('저장할 녹음 데이터가 없습니다.');
      selected = completed.name;
      const known = library.folder === completed.folder ? library.files : [];
      showList({ folder: completed.folder, files: [completed, ...known.filter(file => file.name !== completed.name)] });
      switchTab(true);
      saved = true;
      const note = current.note || (completed.partial ? '저장 오류 전에 기록된 구간을 저장했습니다.' : '');
      $('recordSummary').textContent = note || '녹음을 저장했습니다.';
      status(`저장 완료 · ${completed.name}`, Boolean(note));
    } catch (error) {
      await api.finish(false);
      $('recordSummary').textContent = error.message;
      status(error.message, true);
    } finally {
      capture = null;
      setPhase('idle');
      if (saved) void refreshList().catch(console.error);
    }
  }

  async function startRecording() {
    setPhase('starting');
    let mix;
    let started = false;
    backingEnded = false;
    try {
      if (!audio.hasMic() && !await audio.connect()) throw new Error('마이크를 먼저 연결해 주세요.');
      stopPlayback();
      const config = await value(api.start(audio.recordingRate()));
      started = true;
      const timing = Number($('recordTiming').value);
      mix = await audio.createRecordingMix(config, timing);
      if (backingEnded) throw new Error('반주 연결이 끊겼습니다. 녹음을 다시 시작해 주세요.');
      const current = capture = { mix, writes: Promise.resolve(), pendingBytes: 0, note: '', failure: null };
      current.stopMix = mix.start(data => {
        if (!data.byteLength || current.failure) return;
        if (current.pendingBytes + data.byteLength > maxPendingBytes) {
          current.failure = new Error('저장 장치 응답이 느려 녹음이 중단됐습니다.');
          stopRecording('저장 장치 응답이 느려 기록된 구간만 저장했습니다.');
          return;
        }
        const bytes = data.byteLength;
        current.pendingBytes += bytes;
        current.writes = current.writes.then(async () => {
          await value(api.write(data.buffer));
        }).catch(error => {
          current.failure = error;
          stopRecording('저장 오류 전에 기록된 구간만 저장했습니다.');
        }).finally(() => {
          current.pendingBytes -= bytes;
          mix.acknowledge();
        });
      }, note => {
        if (note) current.note = note;
        void saveRecording(current);
      });
      setPhase('recording');
      const start = performance.now();
      $('recordTime').value = '00:00';
      timer = setInterval(() => {
        const seconds = Math.floor((performance.now() - start) / 1000);
        const pair = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0'));
        $('recordTime').value = pair.join(':');
      }, 200);
      $('recordSummary').textContent = config.mode === 'output' && timing && !mix.timingAvailable
        ? 'WAV 녹음 중입니다. 전체 모니터링으로 합쳐진 소리는 타이밍 보정이 적용되지 않습니다.'
        : config.mode === 'output'
        ? 'Windows 기본 출력과 마이크를 녹음 중입니다. 다른 앱 소리도 포함될 수 있습니다.'
        : '유튜브 반주와 마이크를 24비트 WAV로 녹음 중입니다.';
      status('녹음 중');
    } catch (error) {
      if (started) await api.finish(false);
      mix?.close();
      capture = null;
      setPhase('idle');
      $('recordSummary').textContent = error.message;
      status(error.message, true);
    }
  }

  button.addEventListener('click', () => {
    if (phase === 'idle') startRecording();
    else if (phase === 'recording') stopRecording();
  });
  $('recordTiming').addEventListener('input', event => {
    const offset = Number(event.target.value);
    $('recordTimingValue').value = offset === 0 ? '0 ms' : `${offset > 0 ? '앞으로' : '뒤로'} ${Math.abs(offset)} ms`;
  });
  api.onBackingEnded(() => {
    backingEnded = true;
    stopRecording('반주 연결이 끊겨 녹음된 구간만 저장했습니다.');
  });
  document.addEventListener('mic-lost', () => stopRecording('마이크 연결이 끊겨 녹음된 구간만 저장했습니다.'));
})();
