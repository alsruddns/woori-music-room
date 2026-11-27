const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('woori', {
  getLibrary: () => ipcRenderer.invoke('library:get'),
  chooseFolder: () => ipcRenderer.invoke('library:folder'),
  addFiles: () => ipcRenderer.invoke('library:add-files'),
  saveLink: (url, title, artist) => ipcRenderer.invoke('library:save-link', url, title, artist),
  edit: (kind, key, title, artist, url) => ipcRenderer.invoke('library:edit', kind, key, title, artist, url),
  play: file => ipcRenderer.invoke('media:play', file),
  navigate: url => ipcRenderer.invoke('youtube:navigate', url),
  back: () => ipcRenderer.invoke('youtube:back'),
  forward: () => ipcRenderer.invoke('youtube:forward'),
  reload: () => ipcRenderer.invoke('youtube:reload'),
  setVideoBounds: rect => ipcRenderer.send('layout:video', rect),
  onLayoutNeeded: callback => ipcRenderer.on('layout-needed', callback),
  onLibraryChanged: callback => ipcRenderer.on('library-changed', (_e, value) => callback(value)),
  onHostStatus: callback => ipcRenderer.on('host-status', (_e, value) => callback(value)),
  onMenuAction: callback => ipcRenderer.on('menu-action', (_e, value) => callback(value))
});
