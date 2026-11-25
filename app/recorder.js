// Busted — replay recorder core.
// Keeps the last N minutes of the screen as short video pieces on disk, and
// glues the newest ones into one MP4 when asked.
// Pure Node (no Electron), so it can be tested on its own.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const SEG_SECONDS = 5;
const KEY_SECONDS = 2;                 // keyframe spacing inside each piece
const RETRY_FAST_MS = 2000;            // wait before restarting after a hiccup
const RETRY_SLOW_MS = 10000;           // ...and after many quick failures in a row
const QUICK_FAILS_BEFORE_STALL = 5;    // this many quick failures = "can't see the screen right now"
const REPICK_AFTER_FAILS = 3;          // while stalled, test the encoders again every few tries
const GLUE_TIMEOUT_MS = 10 * 60 * 1000;
const FROZEN_MS = 25000;               // no new video for this long = capture froze: restart it

// Encoders to try, best first. The graphics-card ones (nvenc / amf / qsv)
// barely touch the game's performance; libx264 is the slow CPU fallback.
// quality: 'balanced' (smaller files) or 'high' (sharper, bigger files).
function windowsEncoders(fps, monitor, quality) {
  const grab = `ddagrab=output_idx=${monitor}:framerate=${fps}`;
  const hi = quality === 'high';
  return [
    {
      id: 'nvenc', label: 'NVIDIA (GPU)',
      filter: `${grab}[v]`,
      codec: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'vbr', '-cq', hi ? '19' : '23', '-b:v', '0', '-maxrate', hi ? '60M' : '35M', '-bufsize', hi ? '120M' : '70M'],
    },
    {
      id: 'amf', label: 'AMD (GPU)',
      filter: `${grab}[v]`,
      codec: ['-c:v', 'h264_amf', '-usage', 'lowlatency', '-quality', 'speed', '-rc', 'cqp', '-qp_i', hi ? '18' : '21', '-qp_p', hi ? '20' : '23'],
    },
    {
      id: 'qsv', label: 'Intel (GPU)',
      filter: `${grab},hwmap=derive_device=qsv,format=qsv[v]`,
      codec: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', hi ? '20' : '23'],
    },
    {
      id: 'x264', label: 'CPU (slower)',
      filter: `${grab},hwdownload,format=bgra,format=yuv420p[v]`,
      codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', hi ? '20' : '23', '-pix_fmt', 'yuv420p'],
    },
    // Last resort when Windows won't share the screen through Desktop
    // Duplication (e.g. a laptop whose screen is wired to the other GPU).
    // Slower and records the whole desktop, but it works almost everywhere.
    {
      id: 'x264', label: 'CPU (basic capture)', basic: true,
      input: ['-f', 'gdigrab', '-framerate', String(fps), '-i', 'desktop'],
      filter: (vi) => `[${vi}:v]scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[v]`,
      codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', hi ? '20' : '23', '-pix_fmt', 'yuv420p'],
    },
  ];
}

// The input + filter arguments for one encoder. `vi` is the input number the
// screen gets (the sound pipes come first when there is sound).
function videoArgs(enc, vi) {
  const filter = typeof enc.filter === 'function' ? enc.filter(vi) : enc.filter;
  return { input: enc.input || [], filter };
}
const lastLines = (err, n) => String(err || '').trim().split(/\r?\n/).filter(Boolean).slice(-(n || 1)).join(' | ');

// Ask a child process to finish (ffmpeg stops cleanly on "q"), then make sure.
// Safe to call twice and never throws, even if the process is already gone.
function quitChild(p, graceMs, text) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  try {
    if (p.stdin && !p.stdin.destroyed && p.stdin.writable) p.stdin.end(text === undefined ? 'q' : text);
    else p.kill();
  } catch { try { p.kill(); } catch {} }
  const t = setTimeout(() => { try { p.kill(); } catch {} }, graceMs || 3000);
  p.once('close', () => clearTimeout(t));
}
// Every child we start gets these so a broken pipe can never crash the app.
function guardChild(p) {
  for (const s of [p.stdin, p.stdout, p.stderr]) if (s) s.on('error', () => {});
  return p;
}

// Replay pieces are only ever read as MPEG-TS from a local file.
const TS_IN = ['-protocol_whitelist', 'file', '-f', 'mpegts'];

// Busted's own output folder (Edits / Recordings): made if missing, and refused
// if it is a link or junction to somewhere else (videos would land outside).
function ownDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`The folder "${path.basename(dir)}" points somewhere else, so Busted won't save there.`);
  return dir;
}

// Pick a file name nobody else has, and claim it right away so two saves in
// the same second can't overwrite each other.
function reserveFile(dir, base, ext) {
  for (let n = 1; n < 1000; n++) {
    const f = path.join(dir, n === 1 ? base + ext : `${base} (${n})${ext}`);
    try { fs.closeSync(fs.openSync(f, 'wx')); return f; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error('Could not find a free file name in ' + dir);
}

class Recorder extends EventEmitter {
  constructor(opts) {
    super();
    this.ffmpeg = opts.ffmpegPath;
    this.bufferDir = opts.bufferDir;
    this.clipsDir = opts.clipsDir;
    this.minutes = opts.minutes || 5;
    this.fps = opts.fps || 60;
    this.encoders = opts.encoders || []; // list like windowsEncoders()
    this.log = opts.log || (() => {});
    this.audioHelper = opts.audioHelper || null; // path to busted-audio.exe
    this.audioHelperPre = opts.audioHelperPre || []; // tests only: e.g. node + a pretend helper script
    this.micId = opts.micId || 'default';
    this.getMix = opts.getMix || (() => ({ game: { on: true, vol: 100 }, mic: { on: true, vol: 100 }, discord: { on: true, vol: 100 } }));
    this.helper = null;
    this.hasAudio = false;
    this.proc = null;
    this.encoder = null;
    this.wantRunning = false;
    this.restarts = 0;
    this.stalled = false;
    this.gen = 0;          // bumps on every start/stop; async work from an older gen gives up
    this.runTag = null;    // name prefix of the current recorder's pieces
    this.runs = new Map(); // runTag -> { hasAudio, size } for pieces still on disk
    this.seq = 0;
    this.holds = 0;        // > 0 while a save is copying pieces (don't delete them meanwhile)
    this.children = new Set(); // every short ffmpeg job (tests, glue...) so quitting can end them
    this.tests = new Set();    // just the encoder tests: turning replay off ends these, never a save
    this.activeSaves = new Set(); // save_* folders in use right now
    this.pendingSaves = new Set(); // clip saves still running (quitting waits for them)
    this.interrupted = false;      // capture stopped and hasn't produced video again yet
    this.queue = Promise.resolve(); // start / stop / restarts run one at a time
    this.rec = null;
  }

  get running() { return !!this.proc; }
  // Switched on (it may be between two tries after a hiccup).
  get active() { return this.wantRunning; }

  // Run start/stop style work one after the other, never at the same time.
  _serial(fn) {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  _run(args, timeoutMs, isTest) {
    return new Promise((resolve) => {
      let p;
      try { p = guardChild(spawn(this.ffmpeg, args, { windowsHide: true })); } catch (e) { resolve({ code: -1, err: String(e) }); return; }
      this.children.add(p);
      if (isTest) this.tests.add(p);
      let err = '', timedOut = false;
      p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 8000) err = err.slice(-8000); });
      const t = timeoutMs ? setTimeout(() => { timedOut = true; try { p.kill(); } catch {} }, timeoutMs) : null;
      const done = (code, extra) => { if (t) clearTimeout(t); this.children.delete(p); this.tests.delete(p); resolve({ code, err: err + (extra || '') + (timedOut ? '\n(timed out)' : '') }); };
      p.on('error', (e) => done(-1, '\n' + e.message));
      p.on('close', (code) => done(code));
    });
  }

  // Try each encoder for one second; keep the first that works.
  async pickEncoder(gen) {
    const why = [];
    for (const enc of this.encoders) {
      if (gen !== undefined && gen !== this.gen) throw new Error('stopped');
      const { input, filter } = videoArgs(enc, 0);
      const r = await this._run(['-hide_banner', '-loglevel', 'error', ...input, '-filter_complex', filter,
        '-map', '[v]', '-t', '1', ...enc.codec, '-f', 'null', '-'], 15000, true);
      const reason = r.code === 0 ? '' : (lastLines(r.err, 3) || `exit code ${r.code}`);
      this.log(`encoder test ${enc.label}: ${r.code === 0 ? 'ok' : 'failed: ' + reason}`);
      if (r.code === 0) {
        if (enc.basic) this.log('using basic screen capture (Desktop Duplication is not available)');
        this.encoder = enc;
        return enc;
      }
      why.push(`${enc.label}: ${reason}`);
    }
    if (gen !== undefined && gen !== this.gen) throw new Error('stopped');
    // Keep the real reasons: they are what tells us how to fix it.
    const all = why.join('\n');
    let msg;
    if (/ENOENT|not recognized|No such file/i.test(all)) msg = 'Busted could not find its ffmpeg.exe. Re-copy the whole Busted folder.';
    else if (/access.*denied|E_ACCESSDENIED|0x80070005/i.test(all)) msg = 'Windows would not let Busted see the screen (access denied). Close other recorders/overlays, or unlock the PC, then press Start replay.';
    else msg = 'Could not capture the screen: ' + (why[why.length - 1] || 'unknown reason');
    const e = new Error(msg);
    e.details = why;
    throw e;
  }

  _clearBuffer() {
    fs.mkdirSync(this.bufferDir, { recursive: true });
    for (const f of fs.readdirSync(this.bufferDir)) {
      if (f.startsWith('seg')) { try { fs.unlinkSync(path.join(this.bufferDir, f)); } catch {} }
      // save_* / rec_* folders are kept: recoverLeftovers() turns them into videos.
    }
    this.runs.clear();
  }

  // Delete pieces too old to ever be used: keep a bit more than the replay length.
  _pruneBuffer() {
    if (this.holds > 0) return; // a save is copying them right now
    let pieces;
    try { pieces = this._pieces(); } catch { return; }
    const keep = this.minutes * 60 + 3 * SEG_SECONDS;
    let secs = 0;
    for (let i = pieces.length - 1; i >= 0; i--) {
      const x = pieces[i];
      if (secs <= keep) { secs += x.dur || 0; continue; }
      if (this.rec && !this.rec.seen.has(x.f) && x.t >= this.rec.start - 200) continue; // not copied into the recording yet
      try { fs.unlinkSync(x.p); } catch {}
    }
    let left; try { left = new Set(this._pieces().map((x) => x.run)); } catch { return; }
    for (const tag of [...this.runs.keys()]) if (!left.has(tag) && tag !== this.runTag) this.runs.delete(tag);
  }

  // Turn replay on. Resolves once the recorder process has been launched
  // (whether it then keeps running is reported with 'started' / 'crashed').
  start() {
    // Already on (or turning on): join it instead of starting a second session,
    // which would also leave the running one without crash recovery.
    if (this.wantRunning && (this.proc || this.starting)) return this.starting || Promise.resolve();
    const gen = ++this.gen;
    this.wantRunning = true;
    const p = this._serial(async () => {
      if (gen !== this.gen) return;
      this.stalled = false;
      this.restarts = 0;
      try {
        if (!this.encoder) await this.pickEncoder(gen);
      } catch (e) {
        if (gen === this.gen) this.wantRunning = false;
        if (e.message === 'stopped') return;
        throw e;
      }
      if (gen !== this.gen) return;
      if (this.proc) return; // already running: starting again must not wipe its pieces
      // Give the recording its last pieces, and let a save finish copying,
      // before the old pieces are thrown away.
      if (this.rec) { while (this.rec && this.rec.busy) await new Promise((r) => setTimeout(r, 50)); if (this.rec) await this._recCollect(this.rec, true); }
      for (let i = 0; this.holds > 0 && i < 600; i++) await new Promise((r) => setTimeout(r, 50));
      if (this.finalizing) await this.finalizing.catch(() => {});
      if (gen !== this.gen) return;
      this._clearBuffer();
      this.bufferStart = Date.now();
      await this._spawn(gen);
    });
    this.starting = p;
    const clear = () => { if (this.starting === p) this.starting = null; };
    p.then(clear, clear);
    return p;
  }

  // Start the sound helper and wait until its pipes exist.
  _startHelper(gen) {
    return new Promise((resolve) => {
      if (!this.audioHelper || !fs.existsSync(this.audioHelper)) { resolve(null); return; }
      const session = 'b' + require('crypto').randomBytes(16).toString('hex'); // pipe names nobody can guess
      let h;
      try { h = guardChild(spawn(this.audioHelper, [...this.audioHelperPre, 'capture', '--session', session, '--mic', this.micId], { windowsHide: true })); }
      catch (e) { this.log('sound helper failed: ' + e.message); resolve(null); return; }
      let buf = '', done = false;
      const mine = () => this.helper === h || !done; // ignore messages once this helper is no longer ours
      const finish = (v) => {
        if (done) return;
        done = true; clearTimeout(t);
        if (!v) quitChild(h, 1500, ''); // it didn't make it: don't leave it running
        resolve(v);
      };
      const t = setTimeout(() => { this.log('sound helper did not start in time'); finish(null); }, 8000);
      h.stdout.on('data', (d) => {
        buf += d.toString();
        if (buf.length > 100000) buf = buf.slice(-10000);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line || !mine()) continue;
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'ready' && m.pipes && m.pipes.game && m.pipes.mic && m.pipes.discord) {
            if (gen !== this.gen) { finish(null); continue; }
            finish({ proc: h, pipes: m.pipes });
          } else if (m.type === 'levels') this.emit('levels', m);
          else if (m.type === 'log') this.log('sound: ' + m.msg);
          else if (m.type === 'error') { this.log('sound error: ' + m.msg); finish(null); }
        }
      });
      h.stderr.on('data', (d) => { if (mine()) this.log('sound: ' + d.toString().trim().slice(0, 500)); });
      h.on('error', (e) => { this.log('sound helper failed: ' + e.message); finish(null); });
      h.on('close', (code) => {
        finish(null);
        if (this.helper === h) {
          this.helper = null;
          this.log('sound helper stopped (code ' + code + ')');
          // Recorder and sound must restart together to stay in sync.
          if (this.proc) quitChild(this.proc, 3000);
        }
      });
    });
  }

  _stopHelper(h) {
    h = h || this.helper;
    if (!h) return;
    if (this.helper === h) this.helper = null;
    quitChild(h, 1500, ''); // the sound helper stops when its input closes
  }

  async _spawn(gen) {
    if (!this.wantRunning || gen !== this.gen || this.proc) return;
    const enc = this.encoder;
    const helper = await this._startHelper(gen);
    // Stopped, or a newer start() took over while the sound helper was starting.
    if (!this.wantRunning || gen !== this.gen || this.proc) { if (helper) this._stopHelper(helper.proc); return; }
    const audioIn = [];
    const audioMap = [];
    this.hasAudio = !!helper;
    if (helper) {
      this.helper = helper.proc;
      const mix = this.getMix() || {};
      this.capturedOff = [];
      ['game', 'mic', 'discord'].forEach((n, i) => {
        // No -thread_queue_size here: FFmpeg 7 only accepts it on outputs and
        // refuses to start if it is put before an input.
        audioIn.push('-f', 's16le', '-ar', '48000', '-ac', '2',
          '-probesize', '32', '-analyzeduration', '0', '-i', helper.pipes[n]);
        audioMap.push('-map', `${i}:a`);
        // A sound that is turned off is still read (the helper must not block),
        // but only silence is written to disk: it never sits in the replay pieces.
        if (mix[n] && mix[n].on === false) { audioMap.push(`-filter:a:${i}`, 'volume=0'); this.capturedOff.push(n); }
      });
      audioMap.push('-c:a', 'aac', '-b:a', '160k');
    } else {
      this.log('recording without sound');
    }
    const video = videoArgs(enc, helper ? 3 : 0);
    // Each run writes its own, never-reused piece names, so a hiccup or a save
    // can't wipe or overwrite pieces that are still wanted.
    const tag = (Date.now().toString(36) + (++this.seq).toString(36)).toLowerCase();
    this.runTag = tag;
    this.runs.set(tag, { hasAudio: this.hasAudio, sig: null, startedAt: 0 });
    const args = ['-hide_banner', '-loglevel', 'warning',
      ...audioIn, ...video.input,
      '-filter_complex', video.filter, '-map', '[v]',
      ...audioMap,
      ...enc.codec,
      '-g', String(this.fps * KEY_SECONDS), // a keyframe every 2 s (cuts land on these)
      '-force_key_frames', `expr:gte(t,n_forced*${SEG_SECONDS})`,
      // Every piece starts at time 0, so "cut at 3.2 s into this piece" means just that.
      '-f', 'segment', '-segment_time', String(SEG_SECONDS), '-segment_format', 'mpegts', '-reset_timestamps', '1',
      // ffmpeg adds a line here each time a piece is finished: name, start, end.
      '-segment_list', path.join(this.bufferDir, `seg${tag}.csv`), '-segment_list_type', 'csv',
      path.join(this.bufferDir, `seg${tag}_%06d.ts`)];
    this.log('starting recorder: ' + enc.label + (helper ? ' + sound' : ''));
    let p;
    try { p = guardChild(spawn(this.ffmpeg, args, { windowsHide: true })); }
    catch (e) { p = null; this.log('recorder could not start: ' + e.message); }
    if (!p) { if (helper) this._stopHelper(helper.proc); this._afterExit(gen, 'could not start ffmpeg', null, true); return; }
    this.proc = p;
    this.startedAt = Date.now();
    this.runs.get(tag).startedAt = this.startedAt; // pieces' times count from here
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d.toString()).slice(-6000); });
    p.on('error', (e) => { err += '\n' + e.message; }); // e.g. ffmpeg.exe missing; 'close' follows
    // Only call it "on" once the first piece of video has actually appeared.
    const watch = setInterval(() => {
      if (this.proc !== p) { clearInterval(watch); return; }
      let ok = false;
      try { ok = this._pieces().some((x) => x.run === tag); } catch {}
      if (!ok) return;
      clearInterval(watch);
      if (this.stalled || this.interrupted) this.log('screen capture is back');
      this.stalled = false; this._setInterrupted(false);
      this.emit('started', enc);
    }, 500);
    // Throw away pieces we no longer need, and notice when capture froze
    // (ffmpeg still running but no new video arriving).
    let lastBytes = -1, lastChange = Date.now();
    const pruner = setInterval(() => {
      if (this.proc !== p) { clearInterval(pruner); return; }
      this._pruneBuffer();
      let bytes = 0;
      try { for (const x of this._pieces()) if (x.run === tag) bytes += x.s; } catch {}
      if (bytes !== lastBytes) { lastBytes = bytes; lastChange = Date.now(); }
      else if (Date.now() - lastChange > FROZEN_MS) {
        const frozeSince = lastChange;
        this.log('capture froze (no new video for ' + Math.round(FROZEN_MS / 1000) + ' s), restarting it');
        err += '\ncapture froze';
        this._setInterrupted(true, frozeSince); // the video stopped at the last growth, not now
        lastChange = Date.now();
        quitChild(p, 3000);
      }
    }, SEG_SECONDS * 1000);
    let closed = false;
    p.on('close', (code, signal) => {
      if (closed) return; closed = true;
      clearInterval(watch); clearInterval(pruner);
      if (this.proc === p) this.proc = null;
      if (helper) this._stopHelper(helper.proc);
      if (!this.wantRunning || gen !== this.gen) {
        this.log(`recorder ended on purpose (${!this.wantRunning ? 'replay turned off' : 'a newer start took over'}, run ${gen}, now ${this.gen})`);
        return;
      }
      this._setInterrupted(true, lastChange); // until the next run shows video again
      this._afterExit(gen, `code ${code}${signal ? ' ' + signal : ''}: ${lastLines(err, 4)}`, err);
    });
  }

  // The recorder process ended on its own: decide how to recover.
  // `failedStart`: no new process ran at all, so it counts as a quick failure
  // whatever the last one's age (keeps the backoff and encoder re-checks going).
  _afterExit(gen, why, err, failedStart) {
    this.log('recorder stopped (' + why + ')');
    const quick = failedStart || !this.startedAt || Date.now() - this.startedAt < 10000;
    this.restarts = quick ? this.restarts + 1 : 0;
    // Usually the screen went away for a moment (lock screen, UAC prompt, a game
    // switching display mode). Keep retrying instead of giving up for good.
    if (this.restarts >= QUICK_FAILS_BEFORE_STALL) {
      if (!this.stalled) { this.stalled = true; this.emit('stalled', err || why); }
    } else if (!this.stalled) this.emit('crashed', err || why);
    this._pruneBuffer();
    this._scheduleRetry(gen, this.stalled ? RETRY_SLOW_MS : RETRY_FAST_MS);
  }

  // One pending restart at a time; kick() can bring it forward.
  _scheduleRetry(gen, wait) {
    clearTimeout(this.retryTimer);
    this.retryGen = gen;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this._retry(gen); }, wait);
  }
  _retry(gen) {
    this._serial(async () => {
      if (!this.wantRunning || gen !== this.gen || this.proc) return;
      // Stuck for a while: maybe this encoder no longer works (driver update,
      // other GPU...). Test them all again now and then.
      if (this.stalled && this.restarts % REPICK_AFTER_FAILS === 0) {
        try { await this.pickEncoder(gen); } catch (e) {
          if (e.message === 'stopped' || gen !== this.gen) return;
          this.log('still cannot capture: ' + e.message);
          this.restarts++;
          return this._afterExit(gen, 'no encoder works right now', e.message, true);
        }
      }
      await this._spawn(gen);
    }).catch((e) => {
      // A restart that throws must not end the retries: replay is still wanted.
      this.log('restart failed: ' + e.message);
      if (this.wantRunning && gen === this.gen && !this.proc) this._afterExit(gen, 'restart failed', e.message, true);
    });
  }

  // The PC woke up or was unlocked: if replay is on but waiting to retry, try
  // right now instead of after the wait. Does nothing while it runs or is paused.
  kick(why) {
    if (!this.wantRunning || this.proc || !this.retryTimer || this.retryGen !== this.gen) return false;
    this.log('trying again now (' + why + ')');
    clearTimeout(this.retryTimer); this.retryTimer = null;
    this._retry(this.gen);
    return true;
  }

  // Turn replay off and wait until everything we started has ended.
  stop() {
    this.wantRunning = false;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    this.stalled = false;
    this.interrupted = false;
    const gen = ++this.gen;
    for (const c of this.tests) { try { c.kill(); } catch {} } // encoder tests (saves keep going)
    return this._serial(async () => {
      const p = this.proc;
      if (p) {
        await new Promise((resolve) => {
          if (p.exitCode !== null || p.signalCode !== null) { resolve(); return; }
          p.once('close', resolve);
          quitChild(p, 3000);
        });
      }
      this._stopHelper();
    });
  }

  // New screen / frame rate / quality: the next start tests and picks the encoder again.
  resetEncoder() { this.encoder = null; }

  async setMinutes(m) {
    this.minutes = m;
    // Pieces are kept as they are; only how many we keep changes.
    if (this.wantRunning) this._pruneBuffer();
  }

  // A sound was turned on or off: restart capture so the change reaches the
  // pieces on disk right away (an "off" sound is recorded as silence).
  async setCaptureOff() {
    if (!this.wantRunning || !this.hasAudio) return;
    const mix = this.getMix() || {};
    const off = ['game', 'mic', 'discord'].filter((n) => mix[n] && mix[n].on === false);
    if (off.join() === (this.capturedOff || []).join()) return;
    const p = this.proc;
    if (!p) return; // not running right now: the next start uses the new setting
    // Restart only the capture, like after a hiccup: the replay pieces stay
    // (same 3-track layout, so old and new pieces still glue together).
    this.log('sound turned on/off: restarting capture, replay kept');
    await new Promise((r) => { if (p.exitCode !== null || p.signalCode !== null) r(); else { p.once('close', r); quitChild(p, 3000); } });
    this.restarts = 0; // planned, not a failure
    this.kick('sound setting changed');
  }

  async setMic(id) {
    this.micId = id || 'default';
    if (!this.wantRunning) return;
    const stopping = this.stop();
    const myGen = this.gen; // stop() just took this number; a later pause/start takes a newer one
    await stopping;
    // Only turn back on if nobody paused or restarted replay meanwhile.
    if (this.gen === myGen && !this.wantRunning) await this.start();
  }

  // Ask the sound helper which microphones exist.
  listMics() {
    return new Promise((resolve) => {
      if (!this.audioHelper || !fs.existsSync(this.audioHelper)) { resolve([]); return; }
      let h;
      try { h = guardChild(spawn(this.audioHelper, [...this.audioHelperPre, 'list-mics'], { windowsHide: true })); } catch { resolve([]); return; }
      let out = '';
      const t = setTimeout(() => { try { h.kill(); } catch {} }, 8000);
      h.stdout.on('data', (d) => { out += d; if (out.length > 200000) out = out.slice(-200000); });
      h.on('error', () => { clearTimeout(t); resolve([]); });
      h.on('close', () => {
        clearTimeout(t);
        try {
          const list = JSON.parse(out.trim().split('\n').pop());
          resolve(Array.isArray(list) ? list : []);
        } catch { resolve([]); }
      });
    });
  }

  // How many seconds a clip saved right now would have.
  bufferedSeconds() {
    if (!this.wantRunning) return 0;
    let pieces;
    try { pieces = this._pieces(); } catch { return 0; }
    const picked = this._pick(pieces, this.minutes * 60);
    return Math.min(this.minutes * 60, Math.floor(picked.secs));
  }

  // Finished pieces of one run, from ffmpeg's list: name -> { start, end } in
  // seconds since that run started.
  _finished(tag) {
    const f = path.join(this.bufferDir, `seg${tag}.csv`);
    let st; try { st = fs.statSync(f); } catch { return new Map(); }
    this._csv = this._csv || new Map();
    const c = this._csv.get(tag);
    if (c && c.m === st.mtimeMs && c.s === st.size) return c.map;
    const map = new Map();
    try {
      for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
        const [name, a, b] = line.split(',');
        if (name && Number.isFinite(+a) && Number.isFinite(+b) && +b >= +a) map.set(name.trim(), { start: +a, end: +b });
      }
    } catch {}
    this._csv.set(tag, { m: st.mtimeMs, s: st.size, map });
    return map;
  }

  // Every piece on disk, oldest first, with: closed (ffmpeg finished it), dur
  // (its real length) and ws (wall-clock time its video starts, in ms).
  _pieces() {
    const out = [];
    const done = new Map();
    for (const f of fs.readdirSync(this.bufferDir)) {
      const m = /^seg([a-z0-9]+)_(\d+)\.ts$/.exec(f);
      if (!m) continue;
      const p = path.join(this.bufferDir, f);
      let st; try { st = fs.lstatSync(p); } catch { continue; } // may be deleted right now
      if (!st.isFile() || st.size <= 0) continue; // never a link
      if (!done.has(m[1])) done.set(m[1], this._finished(m[1]));
      const fin = done.get(m[1]).get(f);
      out.push({ p, f, run: m[1], n: +m[2], t: st.mtimeMs, s: st.size, closed: !!fin, dur: fin ? fin.end - fin.start : undefined, st0: fin ? fin.start : undefined });
    }
    // Oldest first: by run (runs are named in time order), then piece number.
    const order = [...this.runs.keys()];
    const rank = (r) => { const i = order.indexOf(r); return i < 0 ? -1 : i; };
    out.sort((a, b) => (a.run === b.run ? a.n - b.n : rank(a.run) - rank(b.run) || a.t - b.t));
    // When each piece's video starts (wall clock). A finished piece was last
    // written when its video ended, so: last write minus its length. The piece
    // still being written starts where the previous one ended (or, for a run's
    // first piece, when ffmpeg was started).
    let prev = null;
    for (const x of out) {
      const run = this.runs.get(x.run);
      if (x.closed) x.ws = x.t - x.dur * 1000;
      else if (prev && prev.run === x.run && prev.closed) x.ws = prev.ws + prev.dur * 1000;
      else if (x.n === 0 && run && run.startedAt) x.ws = run.startedAt;
      if (!x.closed) {
        // Still growing only if its run is the one recording right now;
        // a piece left behind by a crash stopped growing at its last write.
        // (A live piece that stopped growing - capture froze - counts at most
        // 3 s past its last write.)
        const live = x.run === this.runTag && !!this.proc;
        const end = live ? Math.min(Date.now(), x.t + 3000) : x.t;
        x.dur = x.ws ? Math.max(0, Math.min(SEG_SECONDS * 2, (end - x.ws) / 1000)) : (live ? SEG_SECONDS : 0);
      }
      prev = x;
    }
    return out;
  }

  // What a piece's streams look like (video codec, pixel format, size, number
  // of sound tracks): two runs can only be glued if this is the same.
  async _sigOf(file) {
    const r = await this._run(['-hide_banner', ...TS_IN, '-i', file], 10000);
    return Recorder.signature(r.err);
  }
  static signature(probeText) {
    const v = /Stream #\d+:\d+.*?: Video: ([a-z0-9_]+)[^,]*, ([a-z0-9]+)[^,]*?(?:\([^)]*\))?, (\d{2,5}x\d{2,5})/.exec(probeText);
    if (!v) return null;
    const audio = (probeText.match(/Stream #\d+:\d+.*?: Audio:/g) || []).length;
    return `${v[1]}/${v[2]}/${v[3]}/a${audio}`;
  }

  // Which pieces make the last `secs` seconds: newest run, plus earlier runs
  // (from before a hiccup) that look the same, picked by REAL length.
  // Returns { pieces, secs, cut } (cut = seconds to skip at the start).
  // Pieces of other runs must already have their stream signature (sig).
  _pick(all, secs) {
    if (!all.length) return { pieces: [], secs: 0, cut: 0 };
    const newestRun = all[all.length - 1].run;
    const first = this.runs.get(newestRun);
    const picked = [];
    let total = 0;
    for (let i = all.length - 1; i >= 0 && total < secs; i--) {
      const x = all[i];
      if (x.run !== newestRun) {
        const r = this.runs.get(x.run);
        if (!first || !r || r.hasAudio !== first.hasAudio || !r.sig || !first.sig || r.sig !== first.sig) break;
      }
      picked.unshift(x);
      total += x.dur || 0;
    }
    const cut = total > secs + 0.5 ? total - secs : 0;
    return { pieces: picked, secs: Math.min(total, secs), cut };
  }

  // Make sure every run we might glue has its stream signature.
  async _signRuns(all) {
    for (const tag of new Set(all.map((x) => x.run))) {
      const r = this.runs.get(tag);
      if (r && !r.sig) { const x = all.find((y) => y.run === tag); r.sig = await this._sigOf(x.p); }
    }
  }

  static stampName(prefix) {
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    return `${prefix}_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  }

  // Join .ts files (already copied somewhere safe) into one MP4 at `out`
  // (a file name already reserved). Removes `out` again if it fails.
  // opts.inpoint / opts.outpoint: seconds to skip at the start of the first
  // piece / where to stop in the last piece (exact start/stop of a recording).
  async _glue(files, out, hasAudio, opts) {
    opts = opts || {};
    this.lastDropped = false;
    const listDir = path.dirname(files[0]);
    // A new name each time, created with "wx": an existing file or link there is never written through.
    const listFile = path.join(listDir, `list-${require('crypto').randomBytes(6).toString('hex')}.txt`);
    const writeList = async (text) => { await fsp.rm(listFile, { force: true }); await fsp.writeFile(listFile, text, { flag: 'wx' }); };
    // Pieces sit next to the list: name them relatively, so ffmpeg's "safe"
    // mode can refuse anything else (other folders, URLs).
    if (!files.every((f) => path.dirname(f) === listDir && /^[\w.-]+$/.test(path.basename(f)))) throw new Error('Saving failed: unexpected piece names');
    const q = (f) => `file '${path.basename(f)}'`;
    // Cut points are counted from the start of each piece, but a piece's
    // timestamps start a bit after 0 (MPEG-TS adds ~1.4 s): add that.
    const startOf = async (f) => { const r = await this._run(['-hide_banner', ...TS_IN, '-i', f], 10000); const m = /start: (-?[\d.]+)/.exec(r.err); return m ? +m[1] : 0; };
    const inStart = opts.inpoint > 0.3 ? await startOf(files[0]) : 0;
    const outStart = opts.outpoint > 0 ? await startOf(files[files.length - 1]) : 0;
    const list = (fs2, outpoint) => fs2.map((f, i) => {
      let s = q(f);
      // Start on the keyframe at or before the cut (every KEY_SECONDS): ffmpeg
      // would otherwise jump FORWARD to the next one and lose up to 2 s.
      if (i === 0 && opts.inpoint > 0.3) s += `\ninpoint ${(inStart + Math.floor(opts.inpoint / KEY_SECONDS + 1e-6) * KEY_SECONDS).toFixed(3)}`;
      if (i === fs2.length - 1 && outpoint > 0) s += `\noutpoint ${(outStart + outpoint).toFixed(3)}`;
      return s;
    }).join('\n');
    const args = () => ['-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1',
      '-i', listFile, ...this._mixArgs(hasAudio), '-movflags', '+faststart', '-avoid_negative_ts', 'make_zero', out];
    let r;
    try {
      await writeList(list(files, opts.outpoint));
      r = await this._run(args(), GLUE_TIMEOUT_MS);
      if (r.code !== 0 && files.length > 1) {
        // The newest piece may still have been half-written: try once without it.
        this.log('saving failed (' + lastLines(r.err, 2) + '), retrying without the newest piece');
        await writeList(list(files.slice(0, -1), 0));
        r = await this._run(args(), GLUE_TIMEOUT_MS);
        if (r.code === 0) { this.lastDropped = true; this.log('saved without the last few seconds (that piece was damaged)'); }
      }
    } finally {
      await fsp.rm(listFile, { force: true }).catch(() => {}); // only ever this save's own list
    }
    if (r.code !== 0) {
      try { fs.rmSync(out, { force: true }); } catch {}
      throw new Error('Saving failed: ' + (lastLines(r.err, 2) || 'unknown error'));
    }
    // A start cut must never lose footage. If keyframes weren't where we
    // expected, ffmpeg starts later than asked: then keep the whole first piece.
    if (opts.inpoint > 0.3 && opts.expect && !this.lastDropped) {
      const got = await this._durationOf(out);
      if (got !== null && got < opts.expect - 0.6) {
        this.log(`cut came out ${got.toFixed(1)} s instead of ${opts.expect.toFixed(1)} s; keeping the whole first piece`);
        return this._glue(files, out, hasAudio, { outpoint: opts.outpoint });
      }
    }
    return out;
  }

  async _durationOf(file) {
    const r = await this._run(['-hide_banner', '-protocol_whitelist', 'file', '-f', 'mp4', '-i', file], 10000);
    const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(r.err);
    return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
  }

  // Glue the newest pieces into one MP4. Returns the file path.
  // prefix: start of the file name (e.g. the game's name), default "Busted".
  // secs: how much to save (default: the replay length you chose).
  saveClip(prefix, secs) {
    const p = this._saveClip(prefix, secs);
    this.pendingSaves.add(p);
    const done = () => this.pendingSaves.delete(p);
    p.then(done, done);
    return p;
  }

  async _saveClip(prefix, secs) {
    const want = secs > 0 ? Math.min(secs, this.minutes * 60) : this.minutes * 60;
    this.holds++; // keep the pruner away from the pieces while we pick and copy them
    let held = true;
    const release = () => { if (held) { held = false; this.holds--; } };
    let tmp = null, ok = false;
    try {
      const all = this._pieces();
      await this._signRuns(all);
      const { pieces, cut } = this._pick(all, want);
      if (!pieces.length) throw new Error('Nothing recorded yet.');
      const run = this.runs.get(pieces[pieces.length - 1].run);
      const hasAudio = run ? run.hasAudio : this.hasAudio;
      tmp = path.join(this.bufferDir, 'save_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
      this.activeSaves.add(tmp);
      await fsp.mkdir(tmp, { recursive: true });
      // Take the pieces first so the recorder can keep going meanwhile. Finished pieces never
      // change again, so a hard link (instant, no copying) is enough; the one still being
      // written is copied, and so is anything a link can't be made for.
      const files = [];
      for (const [i, x] of pieces.entries()) {
        const dst = path.join(tmp, `p${String(i).padStart(4, '0')}.ts`);
        try {
          if (x.closed) { try { await fsp.link(x.p, dst); } catch { await fsp.copyFile(x.p, dst); } }
          else await fsp.copyFile(x.p, dst);
          files.push(dst);
        } catch (e) { this.log('skipped a piece: ' + e.message); }
      }
      release(); // the copies are ours now
      if (!files.length) throw new Error('Nothing recorded yet.');
      await fsp.mkdir(this.clipsDir, { recursive: true });
      const out = reserveFile(this.clipsDir, Recorder.stampName(prefix || 'Busted'), '.mp4');
      // Exactly the length you asked for (cut lands on the nearest keyframe, max ~2 s).
      const total = pieces.reduce((n, x) => n + (x.dur || 0), 0);
      const r = await this._glue(files, out, hasAudio, { inpoint: files.length === pieces.length ? cut : 0, expect: total - Math.floor(cut / KEY_SECONDS + 1e-6) * KEY_SECONDS });
      ok = true;
      return r;
    } finally {
      release();
      if (tmp) {
        if (ok) fs.rm(tmp, { recursive: true, force: true }, () => { this.activeSaves.delete(tmp); });
        else {
          // Keep the copied pieces: Busted turns them into a video next start.
          const kept = tmp.replace(/save_/, 'save_failed_');
          fs.rename(tmp, kept, () => { this.activeSaves.delete(tmp); });
          this.log('kept the pieces of the failed save in ' + kept);
        }
      }
    }
  }


  // ---------- long recording (record button) ----------
  // Uses the same pieces as the replay: while recording, every finished piece
  // is copied aside; on stop they are glued into one video, cut to the exact
  // moments you pressed start and stop.
  get recording() { return !!this.rec; }
  // Time really captured since Record was pressed, counted from the video
  // pieces themselves (so freezes and pauses don't count).
  recordingSeconds() {
    const rec = this.rec;
    if (!rec) return 0;
    const now = Date.now();
    if (rec._cache && now - rec._cache.at < 900) return rec._cache.v;
    let secs = 0;
    const count = (ws, dur) => {
      if (ws === undefined || !dur) return;
      const from = Math.max(ws, rec.start), to = ws + dur * 1000;
      if (to > from) secs += (to - from) / 1000;
    };
    for (const f of rec.files) count(f.ws, f.dur);
    try { for (const x of this._pieces()) if (!rec.seen.has(x.f)) count(x.ws, x.dur); } catch {}
    const v = Math.floor(secs);
    rec._cache = { at: now, v };
    return v;
  }
  // since: when video really stopped coming (e.g. the last time a piece grew).
  _setInterrupted(on, since) {
    if (on && !this.interrupted) this._intSince = since || Date.now();
    if (!on && this.interrupted && this.rec && this._intSince) this.rec.lost += Date.now() - Math.max(this._intSince, this.rec.start);
    this.interrupted = on;
  }

  startRecording(dir) {
    if (this.rec) return;
    const tmp = path.join(this.bufferDir, 'rec_' + Date.now().toString(36));
    fs.mkdirSync(tmp, { recursive: true });
    this.rec = { start: Date.now(), tmp, dir, seen: new Set(), files: [], runs: new Map(), busy: false, n: 0, lost: 0 };
    this.rec.timer = setInterval(() => { this._recCollect(this.rec, false).catch(() => {}); }, 1000);
    this.log('recording started');
  }

  async _recCollect(rec, final) {
    if (!rec || rec.busy) return;
    rec.busy = true;
    try {
      let pieces;
      try { pieces = this._pieces(); } catch { return; }
      for (const x of pieces) {
        // Pieces that ended before you pressed Record.
        if (x.ws !== undefined ? x.ws + (x.dur || 0) * 1000 < rec.start : x.t < rec.start) continue;
        if (!x.closed && !final) continue; // still being written: take it once ffmpeg finishes it
        if (rec.seen.has(x.f)) continue;
        const run = this.runs.get(x.run);
        if (!run) continue; // left over from before this app started
        // Remember this run's facts now: the run itself may be forgotten later.
        if (!rec.runs.has(x.run)) rec.runs.set(x.run, { hasAudio: run.hasAudio, sig: run.sig, order: rec.runs.size });
        const dst = path.join(rec.tmp, `r${String(rec.n++).padStart(6, '0')}.ts`);
        try {
          await fsp.copyFile(x.p, dst);
          rec.seen.add(x.f); rec.files.push({ p: dst, run: x.run, n: x.n, ws: x.ws, dur: x.dur, closed: x.closed });
        } catch (e) { this.log('rec copy failed (will retry) ' + e.message); } // not marked seen: tried again next time
      }
    } finally { rec.busy = false; }
  }

  // Stop the long recording. Returns the saved files (more than one if the
  // picture size or sound changed in the middle, e.g. a game changed resolution).
  // Everyone asking to stop (button, pause, quit) waits for the same save.
  stopRecording() {
    if (this.rec) {
      const rec = this.rec;
      this.finalizing = this._finishRecording(rec).finally(() => { if (this.finalizing === p) this.finalizing = null; });
      const p = this.finalizing;
      return p;
    }
    return this.finalizing ? this.finalizing.then(() => []) : Promise.resolve([]);
  }

  async _finishRecording(rec) {
    clearInterval(rec.timer);
    const stopAt = Date.now();
    this.rec = null; // no new pieces join; a second stop waits on this.finalizing
    // Wait (up to one piece) for ffmpeg to finish the piece you stopped in, so
    // the last seconds are complete, then cut exactly at the moment you stopped.
    // (The piece may not even be on disk yet: ffmpeg writes in small batches.)
    const runNow = this.runTag;
    for (let i = 0; i < (SEG_SECONDS + 3) * 10 && this.proc && this.runTag === runNow; i++) {
      let covered = false;
      try { covered = this._pieces().some((x) => x.run === runNow && x.closed && x.ws + x.dur * 1000 >= stopAt - 100); } catch {}
      if (covered) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    while (rec.busy) await new Promise((r) => setTimeout(r, 50));
    await this._recCollect(rec, true);
    this.log(`recording stopped, ${rec.files.length} pieces`);
    if (!rec.files.length) { fs.rm(rec.tmp, { recursive: true, force: true }, () => {}); throw new Error('Recording was too short.'); }
    // Time order (a piece whose copy had to be retried may have come in late).
    rec.files.sort((a, b) => (rec.runs.get(a.run).order - rec.runs.get(b.run).order) || (a.n - b.n));
    // Drop pieces that start after you pressed stop.
    rec.files = rec.files.filter((f, i) => i === 0 || f.ws === undefined || f.ws < stopAt);
    // Split into parts that can be glued together.
    const groups = [];
    for (const f of rec.files) {
      const run = rec.runs.get(f.run);
      if (!run.sig) run.sig = await this._sigOf(f.p); // read from our own copy
      const key = run.hasAudio + '|' + run.sig;
      const g = groups[groups.length - 1];
      if (g && g.key === key) g.files.push(f); else groups.push({ key, hasAudio: run.hasAudio, files: [f] });
    }
    ownDir(rec.dir);
    const base = Recorder.stampName('Recording');
    const saved = [];
    try {
      for (const [i, g] of groups.entries()) {
        const first = g.files[0], last = g.files[g.files.length - 1];
        const opts = {};
        if (i === 0 && first.ws !== undefined) opts.inpoint = Math.max(0, (rec.start - first.ws) / 1000);
        if (i === groups.length - 1 && last.ws !== undefined) {
          const out = (stopAt - last.ws) / 1000;
          if (out <= 0.04 && g.files.length > 1) {
            // Stopped right as this piece began: leave it out entirely.
            g.files.pop();
          } else if (out > 0 && (last.dur === undefined || out < last.dur - 0.04)) opts.outpoint = out;
        }
        // What we expect to get: all pieces, minus the start cut (snapped to a keyframe) and the end cut.
        let expect = g.files.reduce((n, f) => n + (f.dur || 0), 0);
        const lastNow = g.files[g.files.length - 1];
        if (opts.inpoint) expect -= Math.floor(opts.inpoint / KEY_SECONDS + 1e-6) * KEY_SECONDS;
        if (opts.outpoint && lastNow.dur) expect -= lastNow.dur - opts.outpoint;
        opts.expect = expect;
        const outFile = reserveFile(rec.dir, groups.length > 1 ? `${base} part ${i + 1}` : base, '.mp4');
        saved.push(await this._glue(g.files.map((f) => f.p), outFile, g.hasAudio, opts));
      }
    } catch (e) {
      // Keep the pieces so nothing is lost; Busted recovers them next start.
      this.log('recording pieces kept in ' + rec.tmp);
      e.message += ' (the raw pieces were kept and will be recovered next time Busted starts)';
      throw e;
    }
    if (groups.length > 1) this.log(`recording saved in ${groups.length} parts (picture size or sound changed)`);
    fs.rm(rec.tmp, { recursive: true, force: true }, () => {});
    return saved;
  }

  // Videos that never got saved (Busted or the PC stopped in the middle of a
  // recording or a save): glue whatever pieces were kept into "Recovered" videos.
  // canUse(bytes) says whether there's disk space for one.
  async recoverLeftovers(recDir, clipsDir, canUse) {
    let names = [];
    try { names = fs.readdirSync(this.bufferDir).filter((f) => /^(rec_|save_)/.test(f)); } catch { return []; }
    const saved = [];
    for (const name of names) {
      const tmp = path.join(this.bufferDir, name);
      if ((this.rec && this.rec.tmp === tmp) || this.activeSaves.has(tmp)) continue;
      const isRec = name.startsWith('rec_');
      // Only Busted's own folders and pieces: links (to files elsewhere) are never followed.
      try { if (!fs.lstatSync(tmp).isDirectory()) continue; } catch { continue; }
      let files = [];
      try {
        files = fs.readdirSync(tmp).filter((f) => /^[rp]\d+\.ts$/.test(f)).sort().map((f) => path.join(tmp, f))
          .filter((f) => { try { return fs.lstatSync(f).isFile(); } catch { return false; } });
      } catch { continue; }
      if (!files.length) { fs.rm(tmp, { recursive: true, force: true }, () => {}); continue; }
      let bytes = 0; for (const f of files) { try { bytes += fs.statSync(f).size; } catch {} }
      if (canUse && !canUse(bytes * 1.2)) { this.log('not enough disk space to recover ' + tmp + ' yet'); continue; }
      try {
        const groups = [];
        for (const f of files) {
          const sig = await this._sigOf(f);
          if (!sig) continue; // a broken piece
          const g = groups[groups.length - 1];
          if (g && g.sig === sig) g.files.push(f); else groups.push({ sig, hasAudio: /\/a3$/.test(sig), files: [f] });
        }
        const dir = isRec ? ownDir(recDir) : clipsDir;
        await fsp.mkdir(dir, { recursive: true });
        const base = (isRec ? 'Recovered recording ' : 'Recovered clip ') + Recorder.stampName('').replace(/^_/, '');
        for (const [i, g] of groups.entries()) {
          const out = reserveFile(dir, groups.length > 1 ? `${base} part ${i + 1}` : base, '.mp4');
          saved.push({ file: await this._glue(g.files, out, g.hasAudio), kind: isRec ? 'recording' : 'clip' });
        }
        fs.rm(tmp, { recursive: true, force: true }, () => {});
        this.log(`recovered an unsaved ${isRec ? 'recording' : 'clip'} (${files.length} pieces)`);
      } catch (e) { this.log('could not recover ' + tmp + ': ' + e.message); }
    }
    return saved;
  }


  // End every ffmpeg job we started (used when quitting).
  // Delete the replay pieces of a recorder that is off (e.g. an option was turned
  // off), once no save is still copying them. Recovery folders are kept.
  async clearPieces() {
    for (let i = 0; (this.holds > 0 || this.pendingSaves.size) && i < 1200; i++) await new Promise((r) => setTimeout(r, 50));
    if (this.wantRunning || this.proc || this.holds > 0) return false;
    try { this._clearBuffer(); } catch { return false; }
    return true;
  }

  killAll() {
    for (const c of this.children) { try { c.kill(); } catch {} }
  }
}

// Track 1 = everything mixed (what any player plays).
// Then each sound on its own track for the editor later.
Recorder.prototype._mixArgs = function (hasAudio) {
  if (!hasAudio) return ['-map', '0:v', '-c', 'copy'];
  const mix = this.getMix() || {};
  const tracks = [['game', 'Game'], ['mic', 'Me (mic)'], ['discord', 'Discord']]
    .map(([k, title], i) => {
      const m = mix[k] || {};
      const vol = Number.isFinite(Number(m.vol)) ? Math.max(0, Math.min(200, Number(m.vol))) / 100 : 1;
      return { k, title, i, on: m.on !== false, vol };
    })
    .filter((t) => t.on);
  if (!tracks.length) return ['-map', '0:v', '-c', 'copy'];
  const parts = tracks.map((t) => `[0:a:${t.i}]volume=${t.vol.toFixed(2)}[a${t.i}]`);
  const ins = tracks.map((t) => `[a${t.i}]`).join('');
  parts.push(tracks.length > 1
    ? `${ins}amix=inputs=${tracks.length}:normalize=0:duration=longest,alimiter=limit=0.95[mix]`
    : `${ins}alimiter=limit=0.95[mix]`);
  const args = ['-filter_complex', parts.join(';'), '-map', '0:v', '-map', '[mix]'];
  tracks.forEach((t) => args.push('-map', `0:a:${t.i}`));
  // The "fast" AAC coder: about twice as quick on a 5-minute clip, hard to tell apart at 192k.
  args.push('-c:v', 'copy', '-c:a', 'copy', '-c:a:0', 'aac', '-b:a:0', '192k', '-aac_coder', 'fast',
    '-metadata:s:a:0', 'title=Everything', '-metadata:s:a:0', 'handler_name=Everything', '-disposition:a', '0', '-disposition:a:0', 'default');
  tracks.forEach((t, n) => args.push(`-metadata:s:a:${n + 1}`, `title=${t.title}`, `-metadata:s:a:${n + 1}`, `handler_name=${t.title}`));
  return args;
};

module.exports = { Recorder, windowsEncoders, SEG_SECONDS, reserveFile, ownDir };
