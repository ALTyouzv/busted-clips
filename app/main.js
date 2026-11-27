// Busted — main process: tray, shortcuts, replay, recording, voice trigger,
// dashboard, editor and popups.
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, shell, dialog, nativeImage, screen, powerMonitor } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');
const { Recorder, windowsEncoders, reserveFile, ownDir } = require('./recorder');
const { Library, realDir } = require('./library');
const { exportEdit, extractTracks, cancelJobs } = require('./editor-core');
const { gameName } = require('./games');
const disk = require('./disk');

// ---------- one copy at a time ----------
// Opening Busted again just shows the one that is already running. Only a
// NEWER version takes over (that's how an update replaces the old one); an
// older or equal copy never pushes the running one out.
const myExe = process.execPath;
const myVersion = app.getVersion();
function newerVersion(a, b) { // is a > b ?
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0), pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
const lockData = { exe: myExe, version: myVersion, quit: process.argv.includes('--quit') };
if (lockData.quit) {
  // "Busted.exe --quit": ask the running Busted to close cleanly (it finishes
  // saving first), then go away. Used by the installer and uninstaller.
  app.requestSingleInstanceLock(lockData);
  app.exit(0);
} else if (!app.requestSingleInstanceLock(lockData)) {
  // The running copy shows its window (or hands over if we are newer and it
  // agrees). Keep trying a few seconds in case it is handing over to us.
  let tries = 0;
  const retry = setInterval(() => {
    tries++;
    if (app.requestSingleInstanceLock(lockData)) { clearInterval(retry); boot(); }
    else if (tries > 16) { clearInterval(retry); app.exit(0); }
  }, 500);
} else {
  boot();
}
// Where the installer puts Busted.
function installedExe() { return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Busted', 'Busted.exe') : ''; }
function isInstalledCopy() { const i = installedExe(); return !!i && path.resolve(i).toLowerCase() === path.resolve(myExe).toLowerCase(); }

const DEFAULTS = {
  minutes: 5,
  hotkey: 'Alt+F8',
  recHotkey: 'Alt+F7',
  // Optional: also keep the other screen (2-screen PCs), saved with its own shortcut.
  // Off by default: when off, nothing extra runs.
  screen2: false,
  hotkey2: 'Alt+F6',
  clipsDir: null, // Videos\Busted
  monitor: 0,
  fps: 60,
  startWithWindows: false,
  micId: 'default',
  mix: { game: { on: true, vol: 100 }, mic: { on: true, vol: 100 }, discord: { on: true, vol: 100 } },
  voice: { on: false, phrase: 'clip that chat', sensitivity: 'medium' },
  showRecBadge: true,
  name: '',
  quality: 'balanced', // or 'high'
  beep: true,
  cleanup: { on: false, gb: 50 }, // keep the clips folder under this size (oldest unstarred clips go first)
  setupDone: false,
  setupSkipped: false,
  tourDone: false, // the short "how to use Busted" tour, shown once after the first-run check
};

let config, configPath, recorder, recorder2, library, tray, mainWin, toastWin, recWin, voiceProc;
let lastStatus = { state: 'starting', text: 'Starting…' };
let lastLevels = null;
let voiceState = { state: 'off', msg: '', last: null };
const logLines = [];
const editors = new Map(); // webContents.id -> { tmpDir, file, info, jobs, exporting }
const shareJobs = new Set(); // ffmpeg jobs making "small copy to share" videos
let quitStarted = false;
let shareBusy = null; // { cancelled } while a share copy is being prepared or made
const runningExports = new Set(); // export promises (editor + share), so quitting can wait for their cleanup
const SENS_KEYS = ['low', 'medium', 'high'];
const MIX_KEYS = ['game', 'mic', 'discord'];

let logSize = -1;
function log(s) {
  const line = `[${new Date().toLocaleTimeString()}] ${s}`;
  logLines.push(line); if (logLines.length > 400) logLines.shift();
  try {
    const f = path.join(app.getPath('userData'), 'busted.log');
    if (logSize < 0) { try { logSize = fs.statSync(f).size; } catch { logSize = 0; } }
    if (logSize > 2 * 1024 * 1024) { // keep the log from growing forever: one old copy is enough
      try { fs.renameSync(f, f + '.old'); } catch {}
      logSize = 0;
    }
    fs.appendFileSync(f, line + '\n'); logSize += line.length + 1;
  } catch {}
}

// Settings from disk are checked field by field; anything odd falls back to
// the default instead of breaking the app.
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const intIn = (x, lo, hi, d) => (Number.isInteger(Number(x)) && Number(x) >= lo && Number(x) <= hi ? Number(x) : d);
const strOr = (x, d, max) => (typeof x === 'string' && x.trim() ? x.slice(0, max || 300) : d);
function cleanConfig(saved) {
  saved = isObj(saved) ? saved : {};
  const defDir = path.join(app.getPath('videos'), 'Busted');
  const c = {
    minutes: intIn(saved.minutes, 1, 30, DEFAULTS.minutes),
    hotkey: strOr(saved.hotkey, DEFAULTS.hotkey, 60),
    recHotkey: strOr(saved.recHotkey, DEFAULTS.recHotkey, 60),
    screen2: saved.screen2 === true,
    hotkey2: strOr(saved.hotkey2, DEFAULTS.hotkey2, 60),
    clipsDir: typeof saved.clipsDir === 'string' && path.isAbsolute(saved.clipsDir) ? saved.clipsDir : defDir,
    monitor: intIn(saved.monitor, 0, 15, DEFAULTS.monitor),
    fps: intIn(saved.fps, 10, 240, DEFAULTS.fps),
    startWithWindows: typeof saved.startWithWindows === 'boolean' ? saved.startWithWindows : DEFAULTS.startWithWindows,
    micId: strOr(saved.micId, DEFAULTS.micId),
    mix: {},
    voice: { ...DEFAULTS.voice },
    showRecBadge: typeof saved.showRecBadge === 'boolean' ? saved.showRecBadge : DEFAULTS.showRecBadge,
    name: typeof saved.name === 'string' ? saved.name.slice(0, 30) : '',
    quality: saved.quality === 'high' ? 'high' : 'balanced',
    beep: typeof saved.beep === 'boolean' ? saved.beep : true,
    cleanup: {
      on: isObj(saved.cleanup) && saved.cleanup.on === true,
      gb: intIn(isObj(saved.cleanup) ? saved.cleanup.gb : 0, 5, 2000, DEFAULTS.cleanup.gb),
    },
    setupDone: saved.setupDone === true,
    setupSkipped: saved.setupSkipped === true,
    tourDone: saved.tourDone === true,
  };
  if (![30, 60].includes(c.fps)) c.fps = 60;
  for (const k of MIX_KEYS) {
    const m = isObj(saved.mix) && isObj(saved.mix[k]) ? saved.mix[k] : {};
    c.mix[k] = { on: typeof m.on === 'boolean' ? m.on : true, vol: intIn(Math.round(Number(m.vol)), 0, 200, 100) };
  }
  if (isObj(saved.voice)) {
    if (typeof saved.voice.on === 'boolean') c.voice.on = saved.voice.on;
    const ph = typeof saved.voice.phrase === 'string' ? cleanPhrase(saved.voice.phrase) : '';
    if (ph.split(' ').length >= 2) c.voice.phrase = ph;
    if (SENS_KEYS.includes(saved.voice.sensitivity)) c.voice.sensitivity = saved.voice.sensitivity;
  }
  return c;
}
function loadConfig() {
  configPath = path.join(app.getPath('userData'), 'config.json');
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') { // broken file: keep it aside instead of silently losing it
      log('settings file could not be read (' + e.message + '), using defaults');
      try { fs.copyFileSync(configPath, configPath + '.broken'); } catch {}
    }
  }
  config = cleanConfig(saved);
  config.clipsDir = realDir(config.clipsDir); // a saved folder that is a link: use the real one
}
function saveConfig() {
  // Write to a temp file and swap it in, so a crash mid-write can't leave half a file.
  const tmp = configPath + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(config, null, 2)); fs.renameSync(tmp, configPath); }
  catch (e) { log('config save failed ' + e); try { fs.rmSync(tmp, { force: true }); } catch {} }
}

// A voice phrase: plain words only (it is passed to the speech listener).
function cleanPhrase(s) { return String(s).replace(/[^A-Za-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60); }

// A file name that is safe on Windows.
function safeName(name, fallback) {
  let n = String(name == null ? '' : name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim();
  n = n.replace(/[. ]+$/g, '').slice(0, 100).replace(/[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(n)) n = '_' + n;
  return n || fallback;
}

// Test switches (BUSTED_*) only work when running from source, never in the
// installed app: another program can't swap ffmpeg or the sound helper through them.
function devEnv(k) { return app.isPackaged ? undefined : process.env[k]; }
function ffmpegPath() {
  if (devEnv('BUSTED_FFMPEG')) return devEnv('BUSTED_FFMPEG');
  const bundled = path.join(process.resourcesPath, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  // The installed app only ever runs its own ffmpeg: if it's missing, capture
  // fails with a clear error instead of running some other ffmpeg on PATH.
  if (app.isPackaged) return bundled;
  return fs.existsSync(bundled) ? bundled : 'ffmpeg';
}
function audioHelperPath() {
  if (devEnv('BUSTED_AUDIO')) return devEnv('BUSTED_AUDIO');
  return path.join(process.resourcesPath, 'audio', 'busted-audio.exe');
}
function encoders(monitor) {
  if (devEnv('BUSTED_TEST_SOURCE')) { // for testing off Windows
    return [{ id: 'x264', label: 'CPU (test)', filter: `${devEnv('BUSTED_TEST_SOURCE')}[v]`, codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] }];
  }
  return windowsEncoders(config.fps, monitor === undefined ? config.monitor : monitor, config.quality);
}
function iconPath(name) { return path.join(__dirname, 'assets', name); }
function recordingsDir() { return path.join(config.clipsDir, 'Recordings'); }
function editsDir() { return path.join(config.clipsDir, 'Edits'); }

// ---------- state for the windows ----------
function stateForUi() {
  return {
    version: app.getVersion(),
    config,
    status: lastStatus,
    encoder: recorder && recorder.encoder ? recorder.encoder.label : null,
    buffered: recorder ? recorder.bufferedSeconds() : 0,
    hasAudio: !!(recorder && recorder.running && recorder.hasAudio),
    soundMode: lastLevels ? lastLevels.mode : null,
    discordRunning: lastLevels ? !!lastLevels.discordRunning : null,
    recording: !!(recorder && recorder.recording),
    recInterrupted: !!(recorder && recorder.recording && (recorder.stalled || recorder.interrupted)),
    saving,
    savingMain: savingNow.has(1), // the main Save button follows only its own screen's save
    hotkeysOk: hotkeyState,
    sources: lastLevels && lastLevels.state ? lastLevels.state : null,
    disk: diskState,
    exe: myExe,
    otherCopy: otherCopyNote(),
    basicCapture: !!(recorder && recorder.encoder && recorder.encoder.basic),
    recSeconds: recorder ? recorder.recordingSeconds() : 0,
    voice: voiceState,
    recentSaves,
    screen2: {
      on: config.screen2,
      screens: screenCount(),
      index: otherScreen(),
      running: !!(recorder2 && recorder2.running),
      stalled: !!(recorder2 && recorder2.active && recorder2.stalled),
      error: config.screen2 ? screen2Error : null,
      encoder: recorder2 && recorder2.encoder ? recorder2.encoder.label : null,
    },
  };
}
function otherCopyNote() {
  const i = installedExe();
  if (!i || isInstalledCopy()) return null;
  try { if (fs.existsSync(i)) return i; } catch {}
  return null;
}
function toMain(channel, data) { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, data); }
function sendState() { toMain('state', stateForUi()); }
// kind says what kind of problem it is, so the window can offer the right fix.
function setStatus(state, text, kind) {
  lastStatus = { state, text, kind: kind || null };
  if (tray) { tray.setToolTip('Busted — ' + shortStatus()); buildTrayMenu(); }
  sendState();
}

// ---------- shortcuts ----------
// "alt+F8", "Alt+f8" and "F8+Alt" are the same shortcut.
function sameKeys(a, b) {
  const norm = (x) => String(x || '').toLowerCase().replace(/commandorcontrol|cmdorctrl|control/g, 'ctrl').split('+').map((k) => k.trim()).sort().join('+');
  return norm(a) === norm(b);
}
let hotkeyState = { hotkey: false, recHotkey: false };
function registerHotkeys() {
  globalShortcut.unregisterAll();
  const ok = {};
  const keys = [['hotkey', () => saveClip('shortcut')], ['recHotkey', () => toggleRecording()]];
  if (config.screen2) keys.push(['hotkey2', () => saveClip('shortcut', 0, 2)]);
  for (const [key, fn] of keys) {
    // The other screen's shortcut can't be the same keys as one of the first two.
    if (key === 'hotkey2' && (sameKeys(config.hotkey2, config.hotkey) || sameKeys(config.hotkey2, config.recHotkey))) ok[key] = false;
    else { try { ok[key] = globalShortcut.register(config[key], fn); } catch { ok[key] = false; } }
    log(`shortcut ${config[key]}: ${ok[key] ? 'ready' : 'could not register'}`);
  }
  hotkeyState = ok;
  return ok;
}

// ---------- saving a clip ----------
let saving = false;
const savingNow = new Set(); // 1 = the main screen, 2 = the other screen (both can save at once)
function fmtLen(secs) {
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return m ? `${m} min${s ? ' ' + s + ' s' : ''}` : `${s} s`;
}
// Every save from the moment it is accepted (also while it asks which game it is),
// so quitting waits for it. No new saves once quitting has started.
const savesInFlight = new Set();
// Restarting a recorder deletes its pieces (the saved minutes start over). So a restart
// first closes the door to new saves (they are refused with a message), then waits for
// the saves already accepted. Saves never use the replay queue, so this can't wait on itself.
let saveGate = null;
async function withSavesHeld(work) {
  let open;
  const gate = new Promise((r) => { open = r; });
  const before = saveGate;
  saveGate = gate;
  const accepted = [...savesInFlight]; // taken right after closing: later saves are refused
  try {
    if (accepted.length) await Promise.race([Promise.allSettled(accepted), new Promise((r) => setTimeout(r, 120000))]);
    return await work();
  } finally {
    if (saveGate === gate) saveGate = before;
    open();
  }
}
function saveClip(source, secs, which) {
  if (quitStarted) return Promise.resolve(false);
  if (saveGate) {
    log('save refused: replay is restarting for a settings change');
    showToast('Not saved', 'Replay is restarting for a settings change, so the saved minutes start over. Try again in a moment.', 'warn');
    return Promise.resolve(false);
  }
  const p = saveClipNow(source, secs, which);
  savesInFlight.add(p);
  const done = () => savesInFlight.delete(p);
  p.then(done, done);
  return p;
}
async function saveClipNow(source, secs, which) {
  const slot = which === 2 ? 2 : 1;
  const rec = slot === 2 ? recorder2 : recorder;
  if (savingNow.has(slot)) return false;
  if (slot === 2 && !config.screen2) return false;
  if (!rec || !rec.active) {
    showToast('Not recording', slot === 2 ? 'The other screen isn’t being kept right now' : 'Replay is paused or stopped', 'warn');
    return false;
  }
  const screenNo = slot === 2 ? rec.screenIdx + 1 : 0;
  savingNow.add(slot); saving = true; sendState();
  log('saving clip (' + source + (slot === 2 ? `, screen ${screenNo}` : '') + ')');
  const game = await foregroundGame(); // ask first: by the time it's saved you may have tabbed out
  if (source !== 'button' && source !== 'tray') showToast('Saving…', game ? `Your ${game} clip` : 'Your last few minutes', 'info', { stay: true });
  try {
    // `secs` = how much was asked for (only the Quick check asks for less);
    // the recorder picks the footage itself. `got` = what the saved file has.
    const want = secs > 0 ? secs : config.minutes * 60;
    if (!enoughSpaceFor(config.clipsDir, want * 4 * 1024 * 1024)) throw new Error('Not enough free disk space to save this clip.');
    let got = Math.min(want, rec.bufferedSeconds());
    let base = source === 'test' ? 'Test' : game ? safeName(game, 'Busted') : 'Busted';
    if (slot === 2) base += ` - Screen ${screenNo}`;
    const file = await rec.saveClip(base, secs > 0 ? secs : undefined);
    // Remember exactly which file Busted wrote (Windows file id + size + time),
    // right away, so auto-cleanup can tell it apart from any other video later.
    const made = fileId(file);
    log('saved ' + file + (game ? ' (' + game + ')' : ''));
    try { const info = await library.probe(file); if (info.duration) got = Math.round(info.duration); } catch {}
    library.tag(file, { source, made, phrase: source === 'voice' ? config.voice.phrase : undefined, secs: got, game: game || undefined });
    lastSaved = file; noteSaved(file); buildTrayMenu();
    let what = '';
    if (rec.hasAudio) {
      const on = [['game', 'game'], ['mic', 'you'], ['discord', 'Discord']].filter(([k]) => config.mix[k].on).map(([, n]) => n);
      what = on.length ? ' · ' + on.join(', ') : ' · no sound';
    }
    if (rec.lastDropped) what += ' · last seconds were damaged, left out';
    if (slot === 2) what = ` · screen ${screenNo}` + what;
    showToast(source === 'voice' ? 'Clip saved by voice' : 'Clip saved', `${fmtLen(got)}${game ? ' · ' + game : ''}${what}`, 'ok');
    toMain('library-changed');
    setTimeout(runCleanup, 2000);
    return true;
  } catch (e) {
    log('save failed: ' + e.message);
    showToast('Could not save', e.message, 'warn');
    return false;
  } finally { savingNow.delete(slot); saving = savingNow.size > 0; sendState(); }
}

// ---------- which game is this? ----------
let lastSaved = null;
// The last few saved files, so the window can briefly mark them as new.
const recentSaves = [];
function noteSaved(file) { recentSaves.push({ file, t: Date.now() }); while (recentSaves.length > 10) recentSaves.shift(); }
function foregroundGame() {
  return new Promise((resolve) => {
    const helper = audioHelperPath();
    if (process.platform !== 'win32' || !fs.existsSync(helper)) { resolve(devEnv('BUSTED_TEST_GAME') || null); return; }
    let out = '', done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let p;
    try { p = spawn(helper, ['foreground'], { windowsHide: true }); } catch { finish(null); return; }
    for (const st of [p.stdin, p.stdout, p.stderr]) if (st) st.on('error', () => {});
    const t = setTimeout(() => { try { p.kill(); } catch {} finish(null); }, 1500);
    p.stdout.on('data', (d) => { out += d; if (out.length > 4000) out = out.slice(0, 4000); });
    p.on('error', () => { clearTimeout(t); finish(null); });
    p.on('close', () => {
      clearTimeout(t);
      try { const m = JSON.parse(out.trim()); finish(gameName(m.exe, m.title)); } catch { finish(null); }
    });
  });
}

// ---------- disk space ----------
let diskState = { free: null, low: false, full: false };
const enoughSpaceFor = (dir, bytes) => disk.enoughSpaceFor(dir, bytes);
let diskWarned = false;
// inChain: already running inside oneAtATime (startReplay), so pause directly
// instead of queueing behind ourselves.
async function checkDisk(inChain) {
  const st = disk.diskStatus([bufferDir(), config.clipsDir]);
  if (st.free === null) return;
  diskState = st;
  const free = st.free;
  if (diskState.full && ((recorder && recorder.active) || (recorder2 && recorder2.active))) {
    log(`disk almost full (${(free / 1024 ** 3).toFixed(1)} GB free): pausing replay`);
    await (inChain ? pauseReplay() : oneAtATime(pauseReplay));
    setStatus('off', `Disk almost full (${(free / 1024 ** 3).toFixed(1)} GB free). Free up space, then press Start replay.`, 'disk');
    showToast('Replay paused: disk almost full', 'Delete some videos, then start replay again', 'warn');
  } else if (diskState.low && !diskWarned) {
    diskWarned = true;
    showToast('Disk space is getting low', `${(free / 1024 ** 3).toFixed(1)} GB left`, 'warn');
  } else if (!diskState.low) diskWarned = false;
}

// ---------- optional auto-cleanup ----------
// Only plain clips in the main folder that Busted itself saved (their note
// remembers the exact size and time of the file Busted wrote, so another video
// put at the same name later doesn't count), oldest first, never starred ones, and never
// recordings, edits or other videos you put there. Off unless turned on in settings.
let cleaning = false;
function fileId(file) {
  try {
    const st = fs.lstatSync(file, { bigint: true });
    if (!st.isFile()) return undefined;
    return { id: String(st.dev) + ':' + String(st.ino), size: Number(st.size), mtime: String(st.mtimeNs) };
  } catch { return undefined; }
}
async function runCleanup() {
  if (!config.cleanup.on || cleaning || !library) return;
  cleaning = true;
  try {
    const items = library.list();
    let total = items.reduce((n, x) => n + x.size, 0);
    const limit = config.cleanup.gb * 1024 ** 3;
    if (total <= limit) return;
    const ours = (file, note) => {
      const m = note && note.made;
      if (!m || !note.source || note.source === 'share' || note.starred) return false;
      const now = fileId(file);
      return !!now && now.id === m.id && now.size === m.size && now.mtime === m.mtime;
    };
    const old = items.filter((x) => x.kind === 'clip' && ours(x.file, x.note) && x.file !== lastSaved).sort((a, b) => a.mtime - b.mtime);
    let n = 0;
    for (const x of old) {
      if (total <= limit) break;
      if (!ours(x.file, library.cache.__notes[x.file.toLowerCase()])) continue; // check again right before
      try { await shell.trashItem(x.file); total -= x.size; n++; log('cleanup: moved to Recycle Bin ' + x.file); } catch (e) { log('cleanup failed ' + e.message); break; }
    }
    if (n) { showToast('Made some room', `${n} old clip${n > 1 ? 's' : ''} moved to the Recycle Bin`, 'info'); toMain('library-changed'); }
  } finally { cleaning = false; }
}

// ---------- long recording ----------
let recTicker = null, recBusy = false;
async function toggleRecording() {
  if (!recorder || recBusy) return; // ignore a second press while starting / saving
  recBusy = true;
  // Queued with the other replay changes, so a recording can't start in the
  // middle of a screen / mic change (it would use the old settings).
  try { await oneAtATime(toggleRecordingNow); } finally { recBusy = false; }
}
async function toggleRecordingNow() {
  if (recorder.recording) {
    clearInterval(recTicker); recTicker = null;
    hideRecBadge();
    showToast('Saving recording…', 'This can take a few seconds', 'info');
    try {
      const files = await recorder.stopRecording();
      for (const f of files) { log('recording saved ' + f); library.tag(f, { source: 'record' }); noteSaved(f); }
      showToast('Recording saved', files.length > 1 ? `${files.length} parts (the picture size changed)` : path.basename(files[0] || ''), 'ok');
      toMain('library-changed');
    } catch (e) {
      log('recording failed: ' + e.message);
      showToast('Could not save recording', e.message, 'warn');
    }
  } else {
    if (!recorder.active) { await startReplay(); }
    if (quitStarted) return; // Quit came while replay was starting: no new recording
    if (!recorder || !recorder.active) { showToast('Not recording', 'Replay could not start', 'warn'); return; }
    if (!enoughSpaceFor(recordingsDir(), 2 * 1024 ** 3)) { showToast('Not enough disk space to record', 'Free up some space first', 'warn'); return; }
    try { recorder.startRecording(ownDir(recordingsDir())); }
    catch (e) { log('recording could not start: ' + e.message); showToast('Could not start recording', e.message, 'warn'); return; }
    showToast('Recording', `Press ${config.recHotkey} again to stop`, 'rec');
    showRecBadge();
    recTicker = setInterval(() => { updateRecBadge(); sendState(); }, 1000);
  }
  buildTrayMenu(); sendState();
}

// ---------- popups ----------
function overlay(opts) {
  const w = new BrowserWindow({
    ...opts, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false,
    webPreferences: webPrefs(),
  });
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setIgnoreMouseEvents(true);
  // Keep Busted's own popups out of the video it records (Windows 10 2004+).
  try { w.setContentProtection(true); } catch {}
  return w;
}
// The screen being recorded (popups go there, so you see them in game).
function capturedDisplay() {
  const all = screen.getAllDisplays();
  return all[config.monitor] || screen.getPrimaryDisplay();
}
function showToast(title, body, kind, opts) {
  const { workArea } = capturedDisplay();
  const w = 380, h = 96;
  if (!toastWin || toastWin.isDestroyed()) {
    toastWin = overlay({ width: w, height: h, x: workArea.x + workArea.width - w - 24, y: workArea.y + 24 });
    toastWin.loadFile(path.join(__dirname, 'toast.html'));
  } else {
    toastWin.setBounds({ width: w, height: h, x: workArea.x + workArea.width - w - 24, y: workArea.y + 24 });
  }
  const msg = { title: String(title), body: String(body || '').slice(0, 140), kind, beep: config.beep && kind !== 'info' };
  const send = () => { if (toastWin && !toastWin.isDestroyed()) { toastWin.webContents.send('toast', msg); toastWin.showInactive(); } };
  if (toastWin.webContents.isLoading()) toastWin.webContents.once('did-finish-load', send); else send();
  clearTimeout(showToast.t); clearTimeout(showToast.idle);
  showToast.t = setTimeout(() => {
    if (!toastWin || toastWin.isDestroyed()) return;
    toastWin.hide();
    // Free the popup's memory if nothing else shows up for a while.
    showToast.idle = setTimeout(() => { if (toastWin && !toastWin.isDestroyed() && !toastWin.isVisible()) { toastWin.destroy(); toastWin = null; } }, 60000);
  }, opts && opts.stay ? 15000 : kind === 'warn' ? 5000 : 3200);
}
function showRecBadge() {
  if (!config.showRecBadge) return;
  const { workArea } = capturedDisplay();
  if (!recWin || recWin.isDestroyed()) {
    recWin = overlay({ width: 200, height: 52, x: workArea.x + 20, y: workArea.y + 20 });
    recWin.loadFile(path.join(__dirname, 'rec.html'));
    recWin.webContents.once('did-finish-load', updateRecBadge);
  }
  recWin.showInactive();
}
function updateRecBadge() {
  if (recWin && !recWin.isDestroyed() && recorder) recWin.webContents.send('rec-time', { secs: recorder.recordingSeconds(), interrupted: !!(recorder.stalled || recorder.interrupted) });
}
function hideRecBadge() { if (recWin && !recWin.isDestroyed()) recWin.hide(); }

// ---------- voice trigger ----------
const SENS = { low: 0.85, medium: 0.72, high: 0.6 };
let voiceCooldown = 0, voiceRestartT = null;
function voiceScript() { return path.join(__dirname, 'voice.ps1').replace('app.asar', 'app.asar.unpacked'); }
function setVoice(state, msg) { voiceState = { ...voiceState, state, msg }; sendState(); }
function startVoice() {
  stopVoice();
  if (!config.voice.on) { setVoice('off', ''); return; }
  if (process.platform !== 'win32') { setVoice('error', 'Voice trigger only works on Windows.'); return; }
  setVoice('starting', 'Starting…');
  const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', voiceScript(),
    '-Phrase', config.voice.phrase, '-ParentPid', String(process.pid)], { windowsHide: true });
  voiceProc = p;
  let buf = '';
  p.stdout.on('error', () => {}); p.stdin.on('error', () => {});
  p.stdout.on('data', (d) => {
    if (voiceProc !== p) return; // an old listener that is shutting down
    buf += d.toString();
    if (buf.length > 100000) buf = '';
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.type === 'ready') { setVoice('on', `Listening for “${config.voice.phrase}”`); log('voice ready (' + m.culture + ')'); }
      else if (m.type === 'error') { setVoice('error', m.msg); log('voice: ' + m.msg); }
      else if (m.type === 'heard') onHeard(m);
    }
  });
  p.stderr.on('data', (d) => { if (voiceProc === p) log('voice: ' + d.toString().trim().slice(0, 300)); });
  p.on('error', (e) => { if (voiceProc === p) setVoice('error', 'Could not start Windows speech: ' + e.message); });
  p.on('close', (code) => {
    if (voiceProc !== p) return;
    voiceProc = null;
    if (voiceState.state !== 'error' && config.voice.on) {
      log('voice stopped (' + code + '), restarting');
      voiceRestartT = setTimeout(startVoice, 3000);
    }
  });
}
function stopVoice() {
  clearTimeout(voiceRestartT);
  const p = voiceProc; voiceProc = null;
  if (p) { try { p.kill(); } catch {} }
}
function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim(); }
async function onHeard(m) {
  const want = norm(config.voice.phrase);
  const isTrigger = m.grammar === 'trigger' || m.match === true || norm(m.text) === want;
  const need = SENS[config.voice.sensitivity] || SENS.medium;
  const conf = Number(m.confidence) || 0;
  const hit = isTrigger && conf >= need;
  // Only the trigger phrase is kept: anything else you said is not stored or shown.
  const last = { text: isTrigger ? config.voice.phrase : '', confidence: conf, hit, saved: false, at: Date.now() };
  voiceState = { ...voiceState, last };
  sendState();
  if (hit && Date.now() > voiceCooldown) {
    voiceCooldown = Date.now() + 5000;
    log(`voice trigger (${conf})`);
    last.saved = await saveClip('voice'); // only say "saved" if it really was
    if (voiceState.last === last) sendState();
  }
}

// ---------- windows & tray ----------
function openMain(page) {
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show(); mainWin.focus();
    if (page) mainWin.webContents.send('go', page);
    return;
  }
  mainWin = new BrowserWindow({
    width: 1180, height: 760, minWidth: 420, minHeight: 520, title: 'Busted',
    backgroundColor: '#0E0F11', icon: iconPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png'), autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  mainWin.loadFile(path.join(__dirname, 'index.html'), page ? { hash: page } : undefined);
  mainWin.on('closed', () => { mainWin = null; });
}

function webPrefs() {
  return { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false };
}

function openEditor(file) {
  // One clip page per video: opening it again just brings it forward.
  for (const [wid, ed] of editors) {
    const ow = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.id === wid);
    if (ow && ed.file === file) { if (ow.isMinimized()) ow.restore(); ow.show(); ow.focus(); return ow; }
  }
  const w = new BrowserWindow({
    width: 1240, height: 820, minWidth: 420, minHeight: 520, title: 'Busted — Clip',
    backgroundColor: '#0E0F11', icon: iconPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png'), autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  const id = w.webContents.id;
  const tmpDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'busted-edit-')); // unique per window
  const jobs = new Set();
  editors.set(id, { tmpDir, file, jobs, info: null, exporting: false });
  w.loadFile(path.join(__dirname, 'editor.html'));
  // Open in front of the main window (it was clicked from there), also once the page is in.
  w.focus();
  w.webContents.once('did-finish-load', () => { if (!w.isDestroyed()) { w.show(); w.moveTop(); w.focus(); } });
  // Closing while exporting: ask first, then stop the export cleanly.
  w.on('close', (ev) => {
    const ed = editors.get(id);
    if (!ed || !ed.exporting || ed.closeOk) return;
    const pick = dialog.showMessageBoxSync(w, { type: 'warning', buttons: ['Keep exporting', 'Stop and close'], defaultId: 0, cancelId: 0,
      message: 'Your video is still exporting.', detail: 'If you close now, the export stops and nothing is saved.' });
    if (pick === 0) { ev.preventDefault(); return; }
    ed.closeOk = true;
  });
  w.on('closed', () => {
    const e = editors.get(id); editors.delete(id);
    if (!e) return;
    // Stop this window's ffmpeg jobs first, then clean up its files.
    const left = [...e.jobs];
    cancelJobs(left);
    Promise.all(left.map((j) => new Promise((r) => { if (j.exitCode !== null || j.signalCode !== null) r(); else { j.once('close', r); setTimeout(r, 5000); } })))
      .then(() => fs.rm(e.tmpDir, { recursive: true, force: true }, () => {}));
  });
  return w;
}

// A few words for the tray: the window has the full story.
function shortStatus() {
  const { state, kind, text } = lastStatus;
  if (state === 'on') return `Ready · last ${config.minutes} min`;
  if (state === 'warn') return kind ? 'Capture interrupted' : 'Restarting…';
  if (state === 'off') return kind === 'paused' ? 'Replay paused' : kind === 'disk' ? 'Disk almost full' : 'Replay is off';
  return String(text || '').slice(0, 40);
}
function buildTrayMenu() {
  if (!tray) return;
  const running = recorder && recorder.active;
  const rec = recorder && recorder.recording;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Busted — ${shortStatus()}`, enabled: false },
    { type: 'separator' },
    { label: `Save last ${config.minutes} min   (${config.hotkey})`, enabled: !!running, click: () => saveClip('tray') },
    ...(config.screen2 ? [{ label: `Save second screen   (${config.hotkey2})`, enabled: !!(recorder2 && recorder2.active), click: () => saveClip('tray', 0, 2) }] : []),
    { label: rec ? `Stop recording   (${config.recHotkey})` : `Start recording   (${config.recHotkey})`, click: toggleRecording },
    { type: 'separator' },
    { label: 'Open Busted', click: () => openMain() },
    ...(lastSaved ? [{ label: 'Play last clip', click: () => { if (fs.existsSync(lastSaved)) shell.openPath(lastSaved); } }] : []),
    { label: 'Open clips folder', click: openClipsFolder },
    { type: 'separator' },
    running ? { label: 'Pause replay', click: () => oneAtATime(pauseReplay) } : { label: 'Start replay', click: () => oneAtATime(startReplay) },
    { label: 'Quit', click: () => { log('Quit chosen from the tray'); app.quit(); } },
  ]));
}

// Start-with-Windows always points at ONE copy: the installed one if it exists.
function applyAutostart() {
  const i = installedExe();
  const exe = i && fs.existsSync(i) ? i : process.execPath;
  try {
    // Remove an entry pointing at this copy if another one is the canonical copy.
    if (exe !== process.execPath) app.setLoginItemSettings({ openAtLogin: false, path: process.execPath, args: ['--hidden'] });
    app.setLoginItemSettings({ openAtLogin: config.startWithWindows, path: exe, args: ['--hidden'] });
  } catch (e) { log('autostart: ' + e.message); }
}

// Opens a folder in Explorer; openPath reports problems as a returned message, not an error.
async function openFolderPath(dir) {
  let msg = '';
  try { fs.mkdirSync(dir, { recursive: true }); msg = await shell.openPath(dir); } catch (e) { msg = e.message; }
  if (msg) { log('open folder failed: ' + msg); showToast('Could not open the folder', msg, 'warn'); }
}
function openEditsFolder() { return openFolderPath(editsDir()); }
function openClipsFolder() { return openFolderPath(config.clipsDir); }

// ---------- recorder control ----------
function bufferDir() { return path.join(app.getPath('userData'), 'buffer'); }
async function startReplay() {
  if (quitStarted) return; // never start replay (or create a recorder) while quitting
  // Option off: pieces it left last time (e.g. Busted was closed mid-way) go first,
  // so they can't be what keeps the disk "full".
  if (!config.screen2) await clearScreen2Pieces();
  // Not with an (almost) full disk: replay would fill it up.
  await checkDisk(true);
  if (diskState.full) {
    setStatus('off', `Disk almost full (${(diskState.free / 1024 ** 3).toFixed(1)} GB free). Free up space, then press Start replay.`, 'disk');
    showToast('Not enough disk space', 'Free up some space, then start replay again', 'warn');
    return;
  }
  if (quitStarted) return;
  if (!recorder) {
    recorder = new Recorder({
      ffmpegPath: ffmpegPath(), bufferDir: bufferDir(), clipsDir: config.clipsDir,
      minutes: config.minutes, fps: config.fps, encoders: encoders(), log,
      audioHelper: audioHelperPath(), micId: config.micId, getMix: () => config.mix,
    });
    recorder.on('levels', (m) => { lastLevels = m; toMain('levels', m); });
    recorder.on('started', () => {
      setStatus('on', `Replay on · keeps last ${config.minutes} min`);
      // The main capture may have switched to / from basic (whole desktop): the other screen follows.
      if (config.screen2) oneAtATime(syncScreen2).catch((e) => log('other screen: ' + e.message));
    });
    recorder.on('crashed', () => setStatus('warn', 'Recorder hiccup, restarting… (your clip so far is kept)'));
    recorder.on('stalled', (why) => {
      // Only blame the screen when it really looks like a screen problem.
      const setup = /Error parsing options|cannot be applied to|Unrecognized option|Option not found/i.test(String(why || ''));
      setStatus('warn', setup
        ? 'The recorder couldn’t start. This is a problem in Busted, not your screen.'
        : 'Windows isn’t letting Busted see the screen (lock screen, a UAC prompt or a game changing display mode). It keeps trying on its own.',
        setup ? 'setup' : 'screen');
      showToast('Capture interrupted', 'Busted is reconnecting on its own', 'warn');
    });
  }
  setStatus('starting', 'Checking your graphics card…');
  try { await recorder.start(); } catch (e) {
    log('start failed: ' + e.message);
    for (const d of e.details || []) log('  ' + d);
    setStatus('off', e.message, 'start');
    showToast('Replay could not start', e.message.slice(0, 120), 'warn');
  }
  await syncScreen2();
}

// ---------- the other screen (optional) ----------
// A second, separate recorder for the screen that isn't picked in Capture.
// It runs only while the option is on, there are 2+ screens and replay is on.
// It has its own pieces folder and its own sound, so the two never wait on each other.
function bufferDir2() { return path.join(app.getPath('userData'), 'buffer2'); }
function screenCount() { try { return screen.getAllDisplays().length; } catch { return 1; } }
// Which physical screen a number is right now (numbers shift when one is unplugged).
function screenIdAt(i) { try { const d = screen.getAllDisplays()[i]; return d ? d.id : null; } catch { return null; } }
function otherScreen() {
  const n = screenCount();
  if (n < 2) return -1;
  // The picked screen is gone (unplugged): don't guess which one is "the other" until it's back or re-picked.
  if (config.monitor >= n) return -1;
  for (let i = 0; i < n; i++) if (i !== config.monitor) return i;
  return -1;
}
// The basic (gdigrab) fallback records the whole desktop, not one screen: never
// for the other screen, or its clips would be labelled "Screen N" but show everything.
const screenOnly = (list) => list.filter((e) => !e.basic);
let screen2Warned = false;
let screen2Error = null; // why the other screen couldn't start (shown in settings)
// Runs inside oneAtATime (or from startReplay, which does).
async function syncScreen2() {
  const idx = otherScreen();
  // Not while the main screen uses basic capture: that records the whole desktop, other screen included.
  const mainBasic = !!(recorder && recorder.encoder && recorder.encoder.basic);
  const want = !quitStarted && config.screen2 && idx >= 0 && !!recorder && recorder.active && !mainBasic && !diskState.full;
  if (!want) {
    if (!config.screen2) await saveOfScreen2Done(); // its pieces are about to be deleted
    if (recorder2 && recorder2.active) { log('other screen: stopped'); try { await recorder2.stop(); } catch (e) { log('other screen: ' + e.message); } }
    screen2Error = null;
    // Option off: its pieces are deleted (they can be GBs). Paused / unplugged: kept like the main screen's.
    if (!config.screen2) await clearScreen2Pieces();
    buildTrayMenu();
    return;
  }
  if (!recorder2) {
    recorder2 = new Recorder({
      ffmpegPath: ffmpegPath(), bufferDir: bufferDir2(), clipsDir: config.clipsDir,
      minutes: config.minutes, fps: config.fps, encoders: screenOnly(encoders(idx)), log: (s) => log('[other screen] ' + s),
      audioHelper: audioHelperPath(), micId: config.micId, getMix: () => config.mix,
    });
    recorder2.screenIdx = idx; recorder2.screenId = screenIdAt(idx); recorder2.quality = config.quality;
    recorder2.on('started', () => { screen2Warned = false; buildTrayMenu(); });
    recorder2.on('stalled', () => {
      if (screen2Warned) return;
      screen2Warned = true;
      showToast('The other screen stopped', 'Busted is reconnecting on its own', 'warn');
    });
    recoverFrom(recorder2);
  }
  // Another screen (same number but a different physical screen counts too), frame rate or
  // quality than it runs with now: restart it with the new one (its old pieces are dropped,
  // so a clip never mixes two screens).
  const id = screenIdAt(idx);
  if (recorder2.screenIdx !== idx || recorder2.screenId !== id || recorder2.fps !== config.fps || recorder2.quality !== config.quality) {
    await saveOfScreen2Done();
    if (recorder2.active) await recorder2.stop();
    recorder2.encoders = screenOnly(encoders(idx)); recorder2.fps = config.fps; recorder2.quality = config.quality;
    recorder2.screenIdx = idx; recorder2.screenId = id; recorder2.resetEncoder();
    await recorder2.clearPieces();
  }
  recorder2.clipsDir = config.clipsDir; recorder2.micId = config.micId;
  if (recorder2.active || quitStarted) return;
  try {
    await recorder2.start();
    screen2Error = recorder2.active ? null : 'It stopped while starting.';
    log(`other screen: keeping screen ${idx + 1} too (${config.hotkey2})`);
  } catch (e) {
    screen2Error = e.message.slice(0, 200);
    log('other screen could not start: ' + e.message);
    for (const d of e.details || []) log('  ' + d);
    showToast('The other screen can’t be kept', e.message.slice(0, 120), 'warn');
  }
  buildTrayMenu();
}
// A save of the other screen counts from the moment it's accepted (savingNow), also
// while it is still asking which game it is, before the recorder holds its pieces.
async function saveOfScreen2Done() {
  for (let i = 0; savingNow.has(2) && i < 2400; i++) await new Promise((r) => setTimeout(r, 50));
}
async function clearScreen2Pieces() {
  await saveOfScreen2Done();
  if (recorder2) { await recorder2.clearPieces(); return; }
  // Not started this time (e.g. Busted was restarted with the option off): pieces left from before.
  let names = [];
  try { names = fs.readdirSync(bufferDir2()); } catch { return; }
  for (const f of names) if (f.startsWith('seg')) { try { fs.unlinkSync(path.join(bufferDir2(), f)); } catch {} }
}
// Clips / recordings cut off last time (crash, power cut): save them now.
function recoverFrom(rec) {
  rec.recoverLeftovers(recordingsDir(), config.clipsDir, (bytes) => enoughSpaceFor(config.clipsDir, bytes)).then((got) => {
    if (!got.length) return;
    for (const g of got) library.tag(g.file, { source: 'recovered' });
    const recs = got.filter((g) => g.kind === 'recording').length;
    showToast(`Recovered ${got.length === 1 ? (recs ? 'a recording' : 'a clip') : got.length + ' videos'}`, 'It was cut off last time Busted closed. It’s in your Library now.', 'ok');
    toMain('library-changed');
  }).catch((e) => log('recover: ' + e.message));
}
// Sleep and the lock screen take the screen away. Note them in the log, and when
// the PC is back, retry replay right away (only if it's on: a pause stays a pause).
function watchPower() {
  const back = (why) => { if (recorder && recorder.active) recorder.kick(why); };
  powerMonitor.on('suspend', () => log('PC going to sleep'));
  powerMonitor.on('resume', () => { log('PC woke up'); back('PC woke up'); });
  powerMonitor.on('lock-screen', () => log('screen locked'));
  powerMonitor.on('unlock-screen', () => { log('screen unlocked'); back('screen unlocked'); });
}
// Changes that stop and restart replay run one at a time. Two at once (e.g. a
// new screen while the mic is switching) could each see replay as "off" in the
// middle of the other's restart, and then nobody turned it back on.
let replayChain = Promise.resolve();
let replayJobs = 0; // queued or running changes (quit waits for the running one)
function oneAtATime(fn) {
  // Once quitting has started, queued changes are skipped: they must not start replay again.
  replayJobs++;
  const run = async () => { try { if (!quitStarted) return await fn(); } finally { replayJobs--; } };
  const p = replayChain.then(run, run);
  replayChain = p.catch(() => {});
  return p;
}
const replayNote = () => (recorder && recorder.active ? 'asked to run' + (recorder.running ? ', running' : ', starting') : 'off');

function changeMic() {
  return oneAtATime(() => withSavesHeld(async () => {
    if (recorder && recorder.active) {
      log('mic changed: restarting replay');
      setStatus('starting', 'Switching mic…');
      try { await recorder.setMic(config.micId); }
      catch (e) { log('mic changed: could not restart replay: ' + e.message); setStatus('warn', 'Replay could not restart after switching the mic: ' + e.message); }
      log('mic changed: replay ' + replayNote());
    } else if (recorder) { recorder.micId = config.micId; log('mic changed (replay is off)'); }
    if (recorder2) recorder2.micId = config.micId;
    if (recorder2 && recorder2.active && recorder && recorder.active) {
      try { await recorder2.setMic(config.micId); } catch (e) { log('other screen: mic change: ' + e.message); }
    }
    await syncScreen2(); // main replay failed to come back: the other screen stops too
  }));
}
function changeCapture() {
  return oneAtATime(() => withSavesHeld(async () => {
    log(`capture settings changed (screen ${config.monitor + 1}, ${config.fps} fps, ${config.quality})`);
    if (!recorder) return;
    const wasOn = recorder.active;
    try {
      if (recorder.recording) await toggleRecordingNow();
      await recorder.stop();
      recorder.encoders = encoders(); recorder.fps = config.fps; recorder.resetEncoder();
      if (recorder2) await recorder2.stop(); // startReplay brings it back on the right screen
    } catch (e) { log('capture settings: ' + e.message); }
    // Whatever went wrong above, replay that was on goes back on.
    if (wasOn) { try { await startReplay(); } catch (e) { log('capture settings: could not restart replay: ' + e.message); } }
    log('capture settings: replay ' + replayNote());
  }));
}

async function pauseReplay() {
  log('replay paused');
  if (recorder && recorder.recording) await toggleRecordingNow();
  if (recorder) await recorder.stop();
  if (recorder2) { try { await recorder2.stop(); } catch (e) { log('other screen: ' + e.message); } }
  screen2Error = null;
  setStatus('off', 'Paused', 'paused');
}

// ---------- IPC ----------
// Only Busted's own pages may call in, and each only for what it needs.
function senderOk(e, roles) {
  const wc = e.sender;
  if (!wc || wc.isDestroyed()) return false;
  if (e.senderFrame && e.senderFrame !== wc.mainFrame) return false; // no iframes
  let url = '';
  try { url = (e.senderFrame || wc).url || wc.getURL(); } catch {}
  if (!url.startsWith('file:')) return false;
  let page = '';
  try { page = path.resolve(fileURLToPath(url.split(/[?#]/)[0])).toLowerCase(); } catch { return false; }
  const ours = (name) => path.resolve(__dirname, name).toLowerCase();
  const isMain = mainWin && !mainWin.isDestroyed() && wc === mainWin.webContents && page === ours('index.html');
  const isEditor = editors.has(wc.id) && page === ours('editor.html');
  return (roles.includes('main') && isMain) || (roles.includes('editor') && isEditor);
}
function handle(channel, roles, fn) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!senderOk(e, roles)) { log('blocked ' + channel + ' from an unexpected page'); throw new Error('Not allowed'); }
    return fn(e, ...args);
  });
}

function registerIpc() {
  handle('get-state', ['main'], () => stateForUi());
  handle('get-log', ['main'], () => logLines.join('\n'));
  handle('save-now', ['main'], async () => { await saveClip('button'); });
  handle('save-test', ['main'], async () => ((await saveClip('test', 10)) ? lastSaved : false)); // the Quick check's 10-second test clip
  handle('rec-toggle', ['main'], async () => { await toggleRecording(); return stateForUi(); });
  handle('toggle', ['main'], async () => { await oneAtATime(async () => { if (recorder && recorder.active) await pauseReplay(); else await startReplay(); }); return stateForUi(); });
  handle('open-folder', ['main'], (_e, which) => (which === 'edits' ? openEditsFolder() : openClipsFolder()));
  handle('show-file', ['main', 'editor'], (_e, f) => { if (isInLibrary(f)) shell.showItemInFolder(path.resolve(String(f))); });
  handle('set-minutes', ['main'], async (_e, m) => {
    m = Math.max(1, Math.min(30, Math.round(Number(m)) || 5));
    config.minutes = m; saveConfig();
    if (recorder) await recorder.setMinutes(m);
    if (recorder2) await recorder2.setMinutes(m);
    buildTrayMenu(); sendState();
    return stateForUi();
  });
  handle('set-hotkey', ['main'], (_e, which, accel) => {
    accel = String(accel || '').slice(0, 60);
    const key = which === 'rec' ? 'recHotkey' : which === 'clip2' ? 'hotkey2' : 'hotkey';
    // The other screen's shortcut only counts while that option is on (when it's
    // off, Alt+F6 etc. stay free for the other two; turning it on then reports a clash).
    const others = ['hotkey', 'recHotkey', 'hotkey2'].filter((k) => k !== key && (k !== 'hotkey2' || config.screen2));
    if (!accel) return { ok: false, msg: 'Press a shortcut first.', state: stateForUi() };
    if (others.some((o) => sameKeys(accel, config[o]))) return { ok: false, msg: 'That shortcut is already used for another action.', state: stateForUi() };
    const before = { hotkey: config.hotkey, recHotkey: config.recHotkey, hotkey2: config.hotkey2 };
    const hotkeyOkBefore = { ...hotkeyState };
    config[key] = accel;
    const ok = registerHotkeys();
    // The other screen's shortcut is only registered while that option is on.
    const live = (k) => k !== 'hotkey2' || config.screen2;
    // It only counts if the new one works AND the others still do.
    if ((live(key) && !ok[key]) || others.some((o) => live(o) && hotkeyOkBefore[o] && !ok[o])) {
      // Put all shortcuts back exactly as they were.
      Object.assign(config, before); registerHotkeys();
      return { ok: false, msg: `${accel} is taken by another app. Try a different one.`, state: stateForUi() };
    }
    saveConfig(); buildTrayMenu();
    return { ok: true, state: stateForUi() };
  });
  handle('list-mics', ['main'], async () => new Recorder({ audioHelper: audioHelperPath() }).listMics());
  handle('set-mic', ['main'], async (_e, id) => {
    config.micId = typeof id === 'string' && id ? id.slice(0, 300) : 'default'; saveConfig();
    await changeMic();
    return stateForUi();
  });
  handle('set-track', ['main'], async (_e, key, val) => {
    if (!MIX_KEYS.includes(key) || !isObj(val)) return stateForUi();
    const t = config.mix[key];
    if (typeof val.on === 'boolean') t.on = val.on;
    if (val.vol !== undefined) t.vol = Math.max(0, Math.min(200, Math.round(Number(val.vol) || 0)));
    saveConfig();
    if (typeof val.on === 'boolean') {
      await oneAtATime(async () => {
        if (recorder && recorder.active) await recorder.setCaptureOff();
        if (recorder2 && recorder2.active) { try { await recorder2.setCaptureOff(); } catch (e) { log('other screen: ' + e.message); } }
      });
    }
    return stateForUi();
  });
  handle('choose-folder', ['main'], async () => {
    const r = await dialog.showOpenDialog(mainWin, { properties: ['openDirectory', 'createDirectory'], defaultPath: config.clipsDir });
    if (!r.canceled && r.filePaths[0] && path.isAbsolute(r.filePaths[0])) {
      // Keep the real folder (not a link to it), so "no links inside the library" can be checked exactly.
      config.clipsDir = realDir(r.filePaths[0]);
      saveConfig();
      if (recorder) recorder.clipsDir = config.clipsDir;
      if (recorder2) recorder2.clipsDir = config.clipsDir;
      toMain('library-changed');
    }
    return stateForUi();
  });
  handle('set-autostart', ['main'], (_e, on) => {
    config.startWithWindows = !!on; saveConfig();
    applyAutostart();
    return stateForUi();
  });
  handle('set-option', ['main'], async (_e, key, val) => {
    if (key === 'screen2' && typeof val === 'boolean' && val !== config.screen2) {
      config.screen2 = val; saveConfig();
      log('keep the other screen: ' + (val ? 'on' : 'off'));
      registerHotkeys(); buildTrayMenu();
      await oneAtATime(syncScreen2);
    }
    if (key === 'name') { config.name = (typeof val === 'string' ? val : '').trim().slice(0, 30); saveConfig(); }
    if (key === 'showRecBadge') { config.showRecBadge = !!val; saveConfig(); if (!val) hideRecBadge(); else if (recorder && recorder.recording) showRecBadge(); }
    if (key === 'beep') { config.beep = !!val; saveConfig(); }
    if (key === 'setupDone') { config.setupDone = !!val; saveConfig(); }
    if (key === 'setupSkipped') { config.setupSkipped = !!val; saveConfig(); }
    if (key === 'tourDone') { config.tourDone = !!val; saveConfig(); }
    if (key === 'cleanup' && isObj(val)) {
      config.cleanup = { on: val.on === true, gb: intIn(Math.round(Number(val.gb)), 5, 2000, config.cleanup.gb) };
      saveConfig(); runCleanup();
    }
    return stateForUi();
  });
  // Screen, frame rate and quality: replay restarts with the new settings.
  handle('set-capture', ['main'], async (_e, v) => {
    if (!isObj(v)) return stateForUi();
    const before = JSON.stringify([config.monitor, config.fps, config.quality]);
    if (v.monitor !== undefined) config.monitor = intIn(v.monitor, 0, 15, config.monitor);
    if (v.fps !== undefined && [30, 60].includes(Number(v.fps))) config.fps = Number(v.fps);
    if (v.quality === 'high' || v.quality === 'balanced') config.quality = v.quality;
    if (JSON.stringify([config.monitor, config.fps, config.quality]) === before) return stateForUi();
    saveConfig();
    await changeCapture();
    return stateForUi();
  });
  handle('list-monitors', ['main'], () => screen.getAllDisplays().map((d, i) => ({
    index: i, primary: d.id === screen.getPrimaryDisplay().id,
    width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor),
  })));
  // A still picture of one screen, so you can see which one is which.
  let previewBusy = false;
  handle('preview-monitor', ['main'], async (_e, idx) => {
    if (previewBusy) return { ok: false, msg: 'Busy, try again' };
    previewBusy = true;
    try { return await previewMonitor(idx); } finally { previewBusy = false; }
  });
  async function previewMonitor(idx) {
    idx = intIn(idx, 0, 15, 0);
    const out = path.join(app.getPath('temp'), `busted-screen-${idx}-${Date.now()}.jpg`);
    const src = devEnv('BUSTED_TEST_SOURCE') ? `${devEnv('BUSTED_TEST_SOURCE').replace(/,?realtime$/, '')}[v]`
      : `ddagrab=output_idx=${idx}:framerate=5,hwdownload,format=bgra,scale=640:-2,format=yuvj420p[v]`;
    const r = await new Promise((resolve) => {
      let p; try { p = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-filter_complex', src, '-map', '[v]', '-frames:v', '1', out], { windowsHide: true }); }
      catch (e) { resolve(e.message); return; }
      let err = ''; p.stderr.on('data', (d) => { err += d; });
      const t = setTimeout(() => { try { p.kill(); } catch {} }, 8000);
      p.on('error', (e) => { clearTimeout(t); resolve(e.message); });
      p.on('close', (code) => { clearTimeout(t); resolve(code === 0 ? null : err.trim().split(/\r?\n/).pop() || 'failed'); });
    });
    if (r || !fs.existsSync(out)) return { ok: false, msg: r || 'No picture' };
    setTimeout(() => fs.rm(out, { force: true }, () => {}), 60000);
    return { ok: true, url: pathToFileURL(out).href };
  }
  // Fix which game a video is from ("" = no game). Only the note changes, not the file.
  handle('set-game', ['main'], (_e, file, name) => {
    if (!isInLibrary(file)) return false;
    const game = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    library.tag(path.resolve(file), { game });
    toMain('library-changed'); return true;
  });
  handle('set-star', ['main'], (_e, file, on) => {
    if (!isInLibrary(file)) return false;
    library.tag(path.resolve(file), { starred: !!on });
    toMain('library-changed'); return true;
  });
  // Drag a video straight from Busted into Discord (or anywhere).
  ipcMain.on('start-drag', (e, file) => {
    if (!senderOk(e, ['main', 'editor']) || !isInLibrary(file)) return;
    let icon = nativeImage.createFromPath(iconPath('icon.png'));
    try { icon = icon.resize({ width: 64 }); } catch {}
    try { e.sender.startDrag({ file: path.resolve(file), icon }); } catch (err) { log('drag: ' + err.message); }
  });
  // Make a copy small enough to send (e.g. on Discord).
  handle('share-export', ['main'], async (e, file, sizeMB) => {
    if (!isInLibrary(file)) throw new Error('Not a Busted video.');
    sizeMB = intIn(Math.round(Number(sizeMB)), 5, 2000, 10);
    if (quitStarted) throw new Error('Busted is closing.');
    if (shareBusy || shareJobs.size) throw new Error('Already making a copy. Wait for it to finish.');
    const me = { cancelled: false };
    shareBusy = me; // taken before the first await, so two clicks can't both start
    let out = null, tmpDir = null;
    // The whole copy (also the first look at the video) counts as running:
    // Cancel and Quit see it from the start.
    const work = (async () => {
      const info = await library.probe(path.resolve(file), shareJobs) // Cancel / Quit stop this too
        .catch((err) => { throw me.cancelled ? new Error('Export was stopped.') : err; });
      if (me.cancelled) throw new Error('Export was stopped.');
      out = reserveFile(ownDir(editsDir()), safeName(path.basename(file, '.mp4') + ` (${sizeMB} MB)`, 'Share'), '.mp4');
      tmpDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'busted-share-'));
      log('share copy ' + out);
      await exportEdit(ffmpegPath(), {
        file: path.resolve(file), out, duration: info.duration, start: 0, end: info.duration, tracks: info.tracks.length ? [{ index: 0, vol: 1, on: true }] : [],
        encId: recorder && recorder.encoder && !recorder.encoder.basic ? recorder.encoder.id : 'x264', tmpDir, jobs: shareJobs, targetMB: sizeMB,
      }, (p) => { if (!e.sender.isDestroyed()) e.sender.send('share-progress', p); });
    })();
    runningExports.add(work);
    try {
      await work;
      library.tag(out, { source: 'share' });
      toMain('library-changed');
      return { ok: true, file: out, size: fs.statSync(out).size };
    } catch (err) {
      if (out) { try { fs.rmSync(out, { force: true }); } catch {} }
      log('share failed: ' + err.message);
      return { ok: false, msg: err.message };
    } finally {
      shareBusy = null; runningExports.delete(work);
      if (tmpDir) fs.rm(tmpDir, { recursive: true, force: true }, () => {});
    }
  });
  handle('share-cancel', ['main'], () => { if (shareBusy) shareBusy.cancelled = true; cancelJobs(shareJobs); });
  handle('open-latest', ['main'], () => lastSaved);
  handle('set-voice', ['main'], (_e, v) => {
    if (!isObj(v)) return stateForUi();
    const old = { ...config.voice };
    if (typeof v.on === 'boolean') config.voice.on = v.on;
    if (typeof v.phrase === 'string') {
      const p = cleanPhrase(v.phrase);
      if (p.split(' ').length >= 2) config.voice.phrase = p;
    }
    if (SENS_KEYS.includes(v.sensitivity)) config.voice.sensitivity = v.sensitivity;
    saveConfig();
    if (old.on !== config.voice.on || old.phrase !== config.voice.phrase) startVoice();
    return stateForUi();
  });

  // Library (dashboard)
  handle('lib-list', ['main'], () => {
    const items = library.list();
    return { items: items.map((x) => ({ ...x, url: pathToFileURL(x.file).href, thumbUrl: x.thumb ? pathToFileURL(x.thumb).href : null })),
      total: items.reduce((n, x) => n + x.size, 0), folder: config.clipsDir };
  });
  handle('lib-delete', ['main'], async (_e, file) => {
    if (!isInLibrary(file)) return false;
    try { await shell.trashItem(file); } catch (e) { log('delete failed ' + e.message); return false; }
    toMain('library-changed'); return true;
  });
  handle('lib-rename', ['main'], (_e, file, name) => {
    if (!isInLibrary(file)) return { ok: false, msg: 'Not a Busted video.' };
    const clean = safeName(name, '');
    if (!clean) return { ok: false, msg: 'Name can’t be empty.' };
    const dst = path.join(path.dirname(path.resolve(file)), clean + '.mp4');
    const sameFile = dst.toLowerCase() === path.resolve(String(file)).toLowerCase(); // only the letter case changes
    if (!sameFile && fs.existsSync(dst)) return { ok: false, msg: 'A video with that name already exists.' };
    try { fs.renameSync(path.resolve(file), dst); } catch (e) { return { ok: false, msg: e.message }; }
    library.moveTag(file, dst);
    toMain('library-changed'); return { ok: true, file: dst };
  });
  handle('lib-play', ['main', 'editor'], (_e, file) => { if (isInLibrary(file)) shell.openPath(file); });
  handle('open-editor', ['main'], (_e, file) => { if (isInLibrary(file)) openEditor(file); });

  // Editor
  handle('editor-load', ['editor'], async (e) => {
    const ed = editors.get(e.sender.id); if (!ed) throw new Error('No video');
    const info = await library.probe(ed.file); // throws if the file can't be read
    ed.info = info;
    // The video opens right away; the separate sounds are prepared after (editor-tracks).
    return { file: ed.file, url: pathToFileURL(ed.file).href, name: path.basename(ed.file, '.mp4'), info, tracksPending: info.tracks.some((t) => t.index > 0) };
  });
  handle('editor-tracks', ['editor'], async (e) => {
    const ed = editors.get(e.sender.id); if (!ed || !ed.info) throw new Error('No video');
    if (!ed.tracksPromise) {
      // Each editor window prepares its sounds once, in its own folder.
      const loadDir = path.join(ed.tmpDir, 'sounds');
      ed.tracksPromise = extractTracks(ffmpegPath(), ed.file, ed.info.tracks, loadDir, ed.jobs);
    }
    try {
      const wavs = await ed.tracksPromise;
      return { tracks: wavs.map((w) => ({ index: w.index, key: w.key, title: w.title, url: pathToFileURL(w.wav).href })) };
    } catch (err) {
      log('editor: ' + err.message);
      ed.tracksPromise = null;
      return { tracks: [], tracksError: 'Could not split the sounds, so only the overall volume can be changed.' };
    }
  });
  // "Library" on the clip page: back to the main window, and close this one (asks first while exporting).
  handle('clip-back', ['editor'], (e) => {
    openMain();
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed()) w.close();
  });
  handle('editor-cancel', ['editor'], (e) => {
    const ed = editors.get(e.sender.id); if (!ed || !ed.exporting) return false;
    cancelJobs(ed.jobs); // the export's ffmpeg
    return true;
  });
  handle('editor-export', ['editor'], async (e, opts) => {
    const ed = editors.get(e.sender.id); if (!ed) throw new Error('No video');
    if (quitStarted) throw new Error('Busted is closing.');
    if (ed.exporting) throw new Error('Already exporting this video.');
    if (!ed.info) throw new Error('The video is still loading.');
    opts = isObj(opts) ? opts : {};
    // Only sound tracks this video really has.
    const nTracks = ed.info.tracks.length;
    const tracks = (Array.isArray(opts.tracks) ? opts.tracks : []).filter((t) => isObj(t) && Number.isInteger(t.index) && t.index >= 0 && t.index < nTracks);
    const base = safeName(opts.name, safeName(path.basename(ed.file, '.mp4') + ' edit', 'Edit'));
    const out = reserveFile(ownDir(editsDir()), base, '.mp4'); // claims the name so two exports can't collide
    const encId = recorder && recorder.encoder && !recorder.encoder.basic ? recorder.encoder.id : 'x264';
    log('export ' + out);
    ed.exporting = true;
    let job;
    try {
      job = exportEdit(ffmpegPath(), {
        start: opts.start, end: opts.end, slow: opts.slow, tracks,
        text: isObj(opts.text) ? { value: opts.text.value, pos: opts.text.pos, size: opts.text.size, fit: Number(opts.text.fit) } : null,
        crop: isObj(opts.crop) ? { x: Number(opts.crop.x), mode: opts.crop.mode === 'fit' ? 'fit' : 'fill' } : null,
        duration: ed.info.duration || opts.duration, file: ed.file, out, encId, tmpDir: ed.tmpDir, jobs: ed.jobs,
        targetMB: [10, 25, 50, 100].includes(Number(opts.targetMB)) ? Number(opts.targetMB) : 0,
      }, (p) => { if (!e.sender.isDestroyed()) e.sender.send('export-progress', p); });
      runningExports.add(job);
      const r = await job;
      toMain('library-changed');
      return r;
    } catch (err) {
      log('export failed: ' + err.message);
      try { fs.rmSync(out, { force: true }); } catch {} // don't leave a broken half-file in Edits
      throw err;
    } finally { ed.exporting = false; runningExports.delete(job); }
  });
}

// Is this a real video file inside the clips folder (links followed)?
function isInLibrary(file) {
  if (typeof file !== 'string' || !file || !/\.mp4$/i.test(file)) return false;
  try {
    const lexRoot = path.resolve(config.clipsDir), lex = path.resolve(file);
    // Only where the Library looks: the clips folder itself, Edits or Recordings.
    const rel = path.relative(lexRoot, lex);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || !['', 'edits', 'recordings'].includes(path.dirname(rel).replace(/^\.$/, '').toLowerCase())) return false;
    const rootReal = fs.realpathSync.native(lexRoot);
    const root = rootReal.toLowerCase();
    const real = fs.realpathSync.native(lex);
    // No links anywhere on the way (the clips folder, Edits, the file): the real path must be the same path.
    if (real.toLowerCase() !== lex.toLowerCase()) return false;
    if (fs.lstatSync(lex).isSymbolicLink()) return false;
    if (!fs.statSync(real).isFile()) return false;
    return real.toLowerCase().startsWith(root + path.sep);
  } catch { return false; }
}

// ---------- startup ----------
function boot() {
  app.on('second-instance', (_e, argv, _cwd, data) => {
    if ((data && data.quit) || (argv || []).includes('--quit')) {
      log('asked to close (update or uninstall): finishing up first');
      app.quit();
      return;
    }
    if (data && data.version && newerVersion(data.version, myVersion)) {
      log(`newer Busted ${data.version} started (${data.exe}), handing over`);
      app.quit(); // waits for recordings/saves to finish (before-quit)
      return;
    }
    if (data && data.exe && data.exe !== myExe) log(`another copy (${data.version || 'old'}) at ${data.exe} was opened; keeping this one`);
    openMain();
  });
  app.on('window-all-closed', () => { /* keep running in the tray */ });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll(); stopVoice();
    for (const ed of editors.values()) cancelJobs(ed.jobs);
    if (shareBusy) shareBusy.cancelled = true; cancelJobs(shareJobs);
    if (library) library.killAll();
  });
  // Busted's windows only ever show Busted's own pages.
  app.on('web-contents-created', (_e, wc) => {
    // No camera, mic, screen, notifications, etc. for the pages: only copying text.
    const allowed = (perm) => perm === 'clipboard-sanitized-write';
    wc.session.setPermissionRequestHandler((_w, perm, cb) => cb(allowed(perm)));
    wc.session.setPermissionCheckHandler((_w, perm) => allowed(perm));
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (ev) => ev.preventDefault()); // pages are loaded by Busted itself, never by a link
    wc.on('will-attach-webview', (ev) => ev.preventDefault());
  });
  let quitting = false, drained = false;
  app.on('before-quit', async (e) => {
    if (!quitStarted) log('quitting');
    quitStarted = true; // no new share copies or exports from here on
    if (drained) { log('quitting: done'); return; }
    // A second quit (tray, installer, --quit) while still finishing up must not cut the saving short.
    if (quitting) { e.preventDefault(); return; }
    const exporting = runningExports.size > 0;
    const busy = savesInFlight.size > 0 || replayJobs > 0
      || (recorder && (recorder.active || recorder.running || recorder.recording || recorder.finalizing || recorder.pendingSaves.size))
      || (recorder2 && (recorder2.active || recorder2.running || recorder2.pendingSaves.size));
    if (!busy && !exporting) return;
    e.preventDefault(); quitting = true;
    try {
      if (exporting) {
        // Stop exports and wait until they've cleaned up their half-written files.
        log('quitting: stopping an export that was running');
        for (const ed of editors.values()) cancelJobs(ed.jobs);
        if (shareBusy) shareBusy.cancelled = true; cancelJobs(shareJobs);
        await Promise.race([Promise.allSettled([...runningExports]), new Promise((r) => setTimeout(r, 15000))]);
      }
      if (savesInFlight.size) {
        log('quitting: waiting for a clip to finish saving');
        await Promise.race([Promise.allSettled([...savesInFlight]), new Promise((r) => setTimeout(r, 120000))]);
      }
      // A replay change already running (screen, mic…) finishes before the recorders are stopped.
      // (Checking encoders can take up to a minute.) If it still runs after that, the guards in
      // startReplay / syncScreen2 stop it from starting anything once quitting has begun.
      await Promise.race([replayChain, new Promise((r) => setTimeout(r, 90000))]);
      if (recorder) {
        // Finish what's being saved first: clips, and a recording (even one
        // whose Stop was pressed just before Quit).
        const wait = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
        try { if (recorder.recording || recorder.finalizing) await wait(recorder.stopRecording(), 120000); } catch (err) { log('recording on quit: ' + err.message); }
        if (recorder.pendingSaves.size) { log('quitting: waiting for a clip to finish saving'); await wait(Promise.allSettled([...recorder.pendingSaves]), 120000); }
        try { await wait(recorder.stop(), 8000); } catch {}
        recorder.killAll(); recorder = null;
      }
      if (recorder2) {
        const wait = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
        if (recorder2.pendingSaves.size) { log('quitting: waiting for a clip of the other screen to finish saving'); await wait(Promise.allSettled([...recorder2.pendingSaves]), 120000); }
        try { await wait(recorder2.stop(), 8000); } catch {}
        recorder2.killAll(); recorder2 = null;
      }
    } finally { drained = true; app.quit(); }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId('Busted');
    loadConfig();
    log(`Busted ${app.getVersion()} starting from ${myExe}`);
    library = new Library({ ffmpegPath: ffmpegPath(), dataDir: app.getPath('userData'), getClipsDir: () => config.clipsDir, log });
    library.on('changed', () => { clearTimeout(boot.lt); boot.lt = setTimeout(() => toMain('library-changed'), 300); });
    registerIpc();
    tray = new Tray(nativeImage.createFromPath(iconPath('tray.png')));
    tray.on('click', () => openMain());
    buildTrayMenu();
    const ok = registerHotkeys();
    // A saved shortcut that no longer works: fall back to the default one.
    let changed = false;
    for (const k of ['hotkey', 'recHotkey']) if (!ok[k] && config[k] !== DEFAULTS[k]) { config[k] = DEFAULTS[k]; changed = true; }
    if (changed) {
      const again = registerHotkeys();
      if (again.hotkey && again.recHotkey) saveConfig();
    }
    if (!hotkeyState.hotkey || !hotkeyState.recHotkey) setTimeout(() => showToast('A shortcut is not working', 'Another app took it. Pick a new one in Busted settings', 'warn'), 2000);
    applyAutostart();
    if (!process.argv.includes('--hidden')) openMain();
    setInterval(sendState, 1000);
    startVoice();
    // A screen plugged in or out: the other-screen recorder follows (listening before replay starts, so a change during startup isn't missed).
    const screensChanged = () => { if (config.screen2) oneAtATime(syncScreen2).catch((e) => log('other screen: ' + e.message)); };
    screen.on('display-added', screensChanged);
    screen.on('display-removed', screensChanged);
    await oneAtATime(startReplay); // queued, so a settings change made right at startup waits for it
    watchPower();
    setInterval(() => { checkDisk().catch(() => {}); }, 30000);
    setInterval(() => { runCleanup().catch(() => {}); }, 60 * 60 * 1000);
    // Recordings that were cut off last time (crash, power cut): save them now.
    if (recorder) recoverFrom(recorder);
    if (devEnv('BUSTED_SELFTEST')) selfTest(Number(devEnv('BUSTED_SELFTEST')));
    if (devEnv('BUSTED_RACETEST')) raceTest();
    if (devEnv('BUSTED_SCREEN2TEST')) screen2Test();
  }).catch((e) => {
    log('startup failed: ' + (e && e.stack || e));
    try { dialog.showErrorBox('Busted could not start', String(e && e.message || e)); } catch {}
  });
}

// Developer check: record a bit, save a clip and a recording, take screenshots, quit.
// No window needed: settings that restart replay, at the same time, must leave it on.
async function raceTest() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(6000);
  const q0 = config.quality;
  for (let i = 0; i < 3; i++) {
    config.quality = config.quality === 'high' ? 'balanced' : 'high';
    config.mix.mic.on = !config.mix.mic.on; // a real sound on/off change, so setCaptureOff restarts capture
    await Promise.all([oneAtATime(async () => { if (recorder && recorder.active) await recorder.setCaptureOff(); }), changeMic(), changeCapture()]);
    await wait(5000);
    log(`racetest ${i + 1}: replay ` + (recorder && recorder.active && recorder.running ? 'ON' : 'OFF (bug)'));
  }
  config.quality = q0; config.mix.mic.on = true;
  log('racetest done');
  app.quit();
}

// Developer check for "also keep the other screen": turn it on, save both screens
// at the same moment, change a capture setting, turn it off, quit.
async function screen2Test() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const st = (n) => log(`screen2test ${n}: main ${recorder && recorder.running ? 'ON' : 'OFF'}, other ${recorder2 && recorder2.running ? 'ON screen ' + (recorder2.screenIdx + 1) : 'OFF'}`);
  await wait(4000);
  st('before');
  await oneAtATime(async () => { config.screen2 = true; registerHotkeys(); await syncScreen2(); });
  log('screen2test hotkey2 registered: ' + hotkeyState.hotkey2);
  await wait(12000);
  st('on');
  // Saves accepted, then a capture change right away: the saves must still get their footage.
  config.quality = config.quality === 'high' ? 'balanced' : 'high';
  const [a, b] = await Promise.all([saveClip('test', 8), saveClip('test', 8, 2), changeCapture()]);
  log(`screen2test saves: main ${a}, other ${b}`);
  // A save pressed while replay is restarting is refused (its footage is being replaced).
  config.quality = config.quality === 'high' ? 'balanced' : 'high';
  const change = changeCapture();
  await wait(50);
  const late = await saveClip('test', 8, 2);
  await change;
  log(`screen2test save during restart: ${late ? 'saved (bug)' : 'refused'}`);
  await wait(8000);
  st('after capture change');
  await oneAtATime(async () => { config.screen2 = false; registerHotkeys(); await syncScreen2(); });
  await wait(1000);
  st('off');
  log('screen2test hotkey2 after off: ' + hotkeyState.hotkey2);
  let left = -1; try { left = fs.readdirSync(bufferDir2()).filter((f) => f.startsWith('seg')).length; } catch {}
  log('screen2test pieces left after off: ' + left);
  log('screen2test done');
  app.quit();
}

async function selfTest(secs) {
  const dir = app.getPath('userData');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // A covered window can't always be captured on Windows: note it and go on (the steps still run).
  const shot = async (win, name) => {
    try { const img = await win.webContents.capturePage(undefined, { stayHidden: true }); fs.writeFileSync(path.join(dir, name), img.toPNG()); }
    catch (e) { log('selftest screenshot ' + name + ': ' + e.message); }
  };
  const js = (code) => mainWin.webContents.executeJavaScript(code, true).catch((e) => log('selftest js: ' + e.message));
  await wait(3000);
  mainWin.setSize(1280, 860); await wait(3000);
  await shot(mainWin, 'selftest-setup1.png');
  await js(`document.getElementById('setupNext').click()`); await wait(2000);
  await shot(mainWin, 'selftest-setup2.png');
  await js(`closeSetup()`);
  await toggleRecording();
  await wait(secs * 1000);
  if (recWin) await shot(recWin, 'selftest-rec.png');
  await saveClip('selftest');
  await wait(500); if (toastWin) await shot(toastWin, 'selftest-toast.png');
  await toggleRecording();
  await wait(4000);
  mainWin.setSize(1280, 860); await wait(1200);
  await shot(mainWin, 'selftest-clips.png');
  mainWin.setSize(1164, 752); await wait(800);
  await shot(mainWin, 'selftest-library-small.png');
  const was = lastStatus;
  setStatus('warn', 'Windows isn’t letting Busted see the screen (lock screen, a UAC prompt or a game changing display mode). It keeps trying on its own.', 'screen'); await wait(600);
  await shot(mainWin, 'selftest-banner.png');
  setStatus(was.state, was.text, was.kind);
  mainWin.setSize(1280, 860); await wait(800);
  await js(`document.querySelector('.item [data-a="more"]').click()`); await wait(400);
  await shot(mainWin, 'selftest-menu.png');
  await js(`document.body.click(); openShare(lib.items[0])`); await wait(600);
  await shot(mainWin, 'selftest-share.png');
  await js(`document.getElementById('shareGo').click()`);
  for (let i = 0; i < 60 && !(await js(`!document.getElementById('shareDone').hidden`)); i++) await wait(1000);
  await shot(mainWin, 'selftest-share-done.png');
  await js(`closeShare(); openPlayer(lib.items[1])`); await wait(1500);
  await shot(mainWin, 'selftest-player.png');
  await js(`closePlayer(); openSetup(3)`); await wait(800);
  await js(`document.getElementById('suTest').click()`);
  for (let i = 0; i < 30 && !(await js(`!!document.querySelector('#suResult .result')`)); i++) await wait(1000);
  await wait(1500);
  await shot(mainWin, 'selftest-setup3.png');
  await js(`document.getElementById('setupNext').click()`); await wait(800);
  mainWin.webContents.send('go', 'settings'); await wait(800);
  await js(`document.getElementById('previewBtn').click()`); await wait(2500);
  mainWin.setSize(1280, 2000); await wait(900);
  await shot(mainWin, 'selftest-settings.png');
  mainWin.setSize(1280, 860);
  const items = library.list();
  const ed = openEditor(items.find((x) => x.tracks && x.tracks.length > 1) ? items.find((x) => x.tracks && x.tracks.length > 1).file : items[0].file);
  ed.setSize(1280, 860);
  await wait(6000);
  await shot(ed, 'selftest-editor.png');
  // A mic change and a capture change at the same moment: replay must end up on.
  const q0 = config.quality;
  config.quality = q0 === 'high' ? 'balanced' : 'high';
  await Promise.all([changeMic(), changeCapture()]);
  await wait(4000);
  log('selftest race: replay ' + (recorder && recorder.active && recorder.running ? 'ON' : 'OFF (bug)'));
  config.quality = q0;
  log('selftest done: ' + items.map((x) => x.name + ' ' + x.duration).join(', '));
  app.quit();
}
