// Busted — the clip library: finds your videos, reads their length and
// sound tracks, and makes small preview pictures. Pure Node.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const TITLE_KEYS = { 'everything': 'mix', 'game': 'game', 'me (mic)': 'mic', 'discord': 'discord' };

// Library videos are only ever read as MP4 from a local file: a file that only
// looks like an .mp4 can't make ffmpeg use another reader or open other files/URLs.
const SAFE_IN = ['-protocol_whitelist', 'file', '-f', 'mp4'];

class Library extends EventEmitter {
  constructor({ ffmpegPath, dataDir, getClipsDir, log }) {
    super();
    this.ffmpeg = ffmpegPath;
    this.thumbDir = path.join(dataDir, 'thumbs');
    this.cacheFile = path.join(dataDir, 'library.json');
    this.getClipsDir = getClipsDir;
    this.log = log || (() => {});
    this.queue = [];
    this.busy = false;
    this.activeKey = null;
    this.jobs = new Set();
    try { fs.mkdirSync(this.thumbDir, { recursive: true }); } catch (e) { this.log('library: ' + e.message); }
    try { this.cache = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); } catch { this.cache = {}; }
    if (!this.cache || typeof this.cache !== 'object' || Array.isArray(this.cache)) this.cache = {};
    if (!this.cache.__notes || typeof this.cache.__notes !== 'object') this.cache.__notes = {};
  }

  folders() {
    const root = this.getClipsDir();
    return { clips: root, recordings: path.join(root, 'Recordings'), edits: path.join(root, 'Edits') };
  }

  _saveCache() {
    clearTimeout(this._st);
    this._st = setTimeout(() => {
      const tmp = this.cacheFile + '.tmp';
      try { fs.writeFileSync(tmp, JSON.stringify(this.cache)); fs.renameSync(tmp, this.cacheFile); } catch {}
    }, 500);
  }

  // Forget videos that no longer exist (and their pictures), now and then.
  _prune(liveKeys) {
    if (Date.now() - (this._lastPrune || 0) < 10 * 60 * 1000) return;
    this._lastPrune = Date.now();
    let changed = false;
    for (const f of Object.keys(this.cache.__notes)) { // notes about videos that are gone
      if (!fs.existsSync(f)) { delete this.cache.__notes[f]; changed = true; }
    }
    for (const k of Object.keys(this.cache)) {
      if (k === '__notes' || liveKeys.has(k) || k === this.activeKey) continue;
      delete this.cache[k]; changed = true;
    }
    try {
      for (const f of fs.readdirSync(this.thumbDir)) {
        const k = f.replace(/\.jpg$/, '');
        if (!liveKeys.has(k) && k !== this.activeKey) { try { fs.unlinkSync(path.join(this.thumbDir, f)); } catch {} }
      }
    } catch {}
    if (changed) this._saveCache();
  }

  killAll() { for (const j of this.jobs) { try { j.kill(); } catch {} } }

  _key(file, st) { return crypto.createHash('md5').update(file + '|' + st.mtimeMs + '|' + st.size).digest('hex'); }

  // Everything in the clips folder and its Recordings / Edits folders.
  list() {
    const f = this.folders();
    const items = [];
    const liveKeys = new Set();
    const scan = (dir, kind) => {
      // Edits / Recordings turned into a link (junction) could point anywhere: don't follow it.
      if (kind !== 'clip') { try { if (fs.lstatSync(dir).isSymbolicLink()) return; } catch { return; } }
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const n of names) {
        if (!/\.mp4$/i.test(n)) continue;
        const file = path.join(dir, n);
        // lstat: a link or junction is skipped, never followed to a file outside the folder.
        let st; try { st = fs.lstatSync(file); } catch { continue; }
        if (!st.isFile()) continue;
        const key = this._key(file, st);
        liveKeys.add(key);
        let meta = this.cache[key];
        if (meta && (typeof meta !== 'object' || (meta.tracks != null && !Array.isArray(meta.tracks)))) { delete this.cache[key]; meta = null; } // damaged entry
        const thumb = path.join(this.thumbDir, key + '.jpg');
        const hasThumb = fs.existsSync(thumb);
        if (!meta || (!hasThumb && !meta.noThumb)) this._enqueue(key, file);
        items.push({
          file, name: n.replace(/\.mp4$/i, ''), kind, size: st.size, mtime: st.mtimeMs,
          note: this.cache.__notes[file.toLowerCase()] || null,
          duration: meta ? meta.duration : null, tracks: meta ? meta.tracks : null,
          thumb: hasThumb ? thumb : null,
        });
      }
    };
    scan(f.clips, 'clip');
    scan(f.edits, 'edit');
    scan(f.recordings, 'recording');
    items.sort((a, b) => b.mtime - a.mtime);
    this._prune(liveKeys);
    return items;
  }

  totalSize() { return this.list().reduce((n, x) => n + x.size, 0); }

  _enqueue(key, file) {
    if (key === this.activeKey || this.queue.some((q) => q.key === key)) return;
    this.queue.push({ key, file });
    this._next();
  }

  async _next() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const { key, file } = this.queue.shift();
    this.activeKey = key;
    try {
      let meta = this.cache[key];
      if (!meta) { meta = await this.probe(file); this.cache[key] = meta; this._saveCache(); }
      const thumb = path.join(this.thumbDir, key + '.jpg');
      if (!fs.existsSync(thumb)) {
        const at = meta.duration ? Math.max(0, meta.duration * 0.4) : 1;
        await this._ff(['-hide_banner', '-loglevel', 'error', '-y', '-ss', at.toFixed(2), ...SAFE_IN, '-i', file,
          '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', thumb]);
        // Don't keep retrying a picture that can't be made (it would loop forever).
        if (!fs.existsSync(thumb)) { meta.noThumb = true; this._saveCache(); }
      }
      if (fs.existsSync(path.join(this.thumbDir, key + '.jpg')) || meta.duration != null) this.emit('changed');
    } catch (e) {
      this.log('library: ' + e.message);
      this.cache[key] = { duration: null, tracks: null, noThumb: true, bad: true }; this._saveCache(); // don't retry on every refresh
    }
    this.activeKey = null;
    this.busy = false;
    setImmediate(() => this._next());
  }

  // `owner`: an extra job set (e.g. the share copy's), so its owner can stop this run too.
  _ff(args, timeoutMs, owner) {
    return new Promise((resolve) => {
      let p;
      try { p = spawn(this.ffmpeg, args, { windowsHide: true }); } catch (e) { resolve({ code: -1, err: String(e) }); return; }
      for (const s of [p.stdin, p.stdout, p.stderr]) if (s) s.on('error', () => {});
      this.jobs.add(p); if (owner) owner.add(p);
      let err = '', settled = false;
      const t = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs || 30000);
      const done = (code, extra) => { if (settled) return; settled = true; clearTimeout(t); this.jobs.delete(p); if (owner) owner.delete(p); resolve({ code, err: err + (extra || '') }); };
      p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
      p.on('error', (e) => done(-1, String(e)));
      p.on('close', (code) => done(code));
    });
  }

  // Read length and sound tracks from ffmpeg's description of the file.
  async probe(file, owner) {
    const r = await this._ff(['-hide_banner', ...SAFE_IN, '-i', file], 0, owner);
    const out = r.err;
    // ffmpeg exits with an error here on purpose (no output given), so judge by what it printed.
    if (r.code === -1) throw new Error('Could not run ffmpeg: ' + out);
    if (!/Stream #\d+:\d+.*: Video:/.test(out)) {
      throw new Error('Could not read this video' + (/Invalid data|moov atom not found/i.test(out) ? ' (the file looks damaged)' : ''));
    }
    let duration = null;
    const m = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) duration = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
    const tracks = [];
    const lines = out.split(/\r?\n/);
    let audioIndex = -1, current = null;
    for (const line of lines) {
      if (/Stream #\d+:\d+.*: Audio:/.test(line)) {
        audioIndex++;
        current = { index: audioIndex, key: audioIndex === 0 ? 'mix' : 'track' + audioIndex, title: audioIndex === 0 ? 'Everything' : 'Track ' + audioIndex };
        tracks.push(current);
      } else if (/Stream #\d+:\d+/.test(line)) {
        current = null;
      } else if (current) {
        // MP4 keeps a track's name as handler_name; other files use title.
        const t = line.match(/^\s+(?:title|handler_name|name)\s*:\s*(.+)$/);
        if (t) { current.title = t[1].trim(); current.key = TITLE_KEYS[current.title.toLowerCase()] || current.key; }
      }
    }
    const v = out.match(/Stream #\d+:\d+.*: Video:.*?(\d{3,5})x(\d{3,5})/);
    return { duration, tracks, width: v ? +v[1] : null, height: v ? +v[2] : null };
  }

  // Small facts we know about a file (e.g. how it was saved).
  tag(file, note) {
    this.cache.__notes[file.toLowerCase()] = { ...(this.cache.__notes[file.toLowerCase()] || {}), ...note };
    this._saveCache();
  }
  moveTag(from, to) {
    const n = this.cache.__notes[from.toLowerCase()];
    if (n) { delete this.cache.__notes[from.toLowerCase()]; this.cache.__notes[to.toLowerCase()] = n; this._saveCache(); }
  }
}

// The real folder behind a path (a link or junction to the clips folder becomes
// the folder itself), so the Library and the open/rename/delete checks agree.
// A folder that doesn't exist yet stays as it is.
function realDir(p) {
  try { return fs.realpathSync.native(p); } catch { return p; }
}

module.exports = { Library, SAFE_IN, realDir };
