(() => {
  const button = document.getElementById('downloadApp');
  const status = document.getElementById('downloadStatus');
  if (!button?.dataset.package) return;
  let busy = false;
  button.addEventListener('click', async event => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    button.setAttribute('aria-disabled', 'true');
    let url;
    try {
      status.textContent = '다운로드를 준비하고 있습니다.';
      const manifestUrl = new URL(button.dataset.package, location.href);
      const response = await fetch(manifestUrl);
      if (!response.ok) throw new Error('다운로드 정보를 열지 못했습니다.');
      const manifest = await response.json();
      const parts = [];
      let loaded = 0;
      for (const chunk of manifest.chunks) {
        const result = await fetch(new URL(chunk.name, manifestUrl));
        if (!result.ok) throw new Error('파일을 받지 못했습니다.');
        const blob = await result.blob();
        if (blob.size !== chunk.size) throw new Error('파일의 일부가 누락됐습니다.');
        parts.push(blob);
        loaded += blob.size;
        status.textContent = `받는 중 ${Math.round(loaded * 100 / manifest.size)}%`;
      }
      if (loaded !== manifest.size) throw new Error('파일 크기가 일치하지 않습니다.');
      url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
      const save = document.createElement('a');
      save.href = url;
      save.download = manifest.filename;
      document.body.append(save);
      save.click();
      save.remove();
      status.textContent = '다운로드를 시작했습니다.';
    } catch (error) {
      status.textContent = `${error.message} 잠시 뒤 다시 시도해 주세요.`;
    } finally {
      if (url) setTimeout(() => URL.revokeObjectURL(url), 60_000);
      busy = false;
      button.removeAttribute('aria-disabled');
    }
  });
})();
