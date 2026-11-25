const { contextBridge, ipcRenderer } = require('electron');

const on = (ch) => (cb) => ipcRenderer.on(ch, (_e, d) => cb(d));

contextBridge.exposeInMainWorld('busted', {
  // app state + settings
  getState: () => ipcRenderer.invoke('get-state'),
  getLog: () => ipcRenderer.invoke('get-log'),
  saveNow: () => ipcRenderer.invoke('save-now'),
  saveTest: () => ipcRenderer.invoke('save-test'),
  recToggle: () => ipcRenderer.invoke('rec-toggle'),
  toggle: () => ipcRenderer.invoke('toggle'),
  openFolder: (which) => ipcRenderer.invoke('open-folder', which),
  showFile: (f) => ipcRenderer.invoke('show-file', f),
  setMinutes: (m) => ipcRenderer.invoke('set-minutes', m),
  setHotkey: (which, a) => ipcRenderer.invoke('set-hotkey', which, a),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  setAutostart: (v) => ipcRenderer.invoke('set-autostart', v),
  setOption: (k, v) => ipcRenderer.invoke('set-option', k, v),
  listMics: () => ipcRenderer.invoke('list-mics'),
  setMic: (id) => ipcRenderer.invoke('set-mic', id),
  setTrack: (k, v) => ipcRenderer.invoke('set-track', k, v),
  setVoice: (v) => ipcRenderer.invoke('set-voice', v),
  // library
  libList: () => ipcRenderer.invoke('lib-list'),
  libDelete: (f) => ipcRenderer.invoke('lib-delete', f),
  libRename: (f, n) => ipcRenderer.invoke('lib-rename', f, n),
  libPlay: (f) => ipcRenderer.invoke('lib-play', f),
  openEditor: (f) => ipcRenderer.invoke('open-editor', f),
  setStar: (f, on) => ipcRenderer.invoke('set-star', f, on),
  setGame: (f, name) => ipcRenderer.invoke('set-game', f, name),
  startDrag: (f) => ipcRenderer.send('start-drag', f),
  shareExport: (f, mb) => ipcRenderer.invoke('share-export', f, mb),
  shareCancel: () => ipcRenderer.invoke('share-cancel'),
  openLatest: () => ipcRenderer.invoke('open-latest'),
  // capture settings
  setCapture: (v) => ipcRenderer.invoke('set-capture', v),
  listMonitors: () => ipcRenderer.invoke('list-monitors'),
  previewMonitor: (i) => ipcRenderer.invoke('preview-monitor', i),
  // editor
  editorLoad: () => ipcRenderer.invoke('editor-load'),
  editorTracks: () => ipcRenderer.invoke('editor-tracks'),
  editorExport: (o) => ipcRenderer.invoke('editor-export', o),
  editorCancel: () => ipcRenderer.invoke('editor-cancel'),
  clipBack: () => ipcRenderer.invoke('clip-back'),
  // events
  onState: on('state'),
  onLevels: on('levels'),
  onLibraryChanged: on('library-changed'),
  onGo: on('go'),
  onToast: on('toast'),
  onRecTime: on('rec-time'),
  onExportProgress: on('export-progress'),
  onShareProgress: on('share-progress'),
});
