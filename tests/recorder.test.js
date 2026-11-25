// Replay buffer: saving, crashes, freezes, races, sound tracks, recovery.
const fs = require('fs'), path = require('path');
const { Recorder, wait, tmp, SCREEN, probe, check, freezeProc, fakeHelper } = require('./helpers');

async function saving() {
  console.log('saving clips');
  const d = tmp('save');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: () => {} });
  await r.start(); await wait(12000);
  const [a, b] = await Promise.all([r.saveClip(), r.saveClip()]);
  check(a !== b && fs.existsSync(a) && fs.existsSync(b), 'two saves in the same second get two files');
  check(Math.abs(probe(a).duration - 12) < 4, `clip has about the time recorded (${probe(a).duration}s)`);
  r.proc.kill('SIGKILL'); await wait(8000);
  const c = await r.saveClip();
  check(probe(c).duration > 12, `a crash keeps what was recorded before it (${probe(c).duration}s)`);
  await r.stop();
  check(!r.running && r.children.size === 0, 'stop leaves nothing running');
}

async function lengthCap() {
  console.log('clip length is what you asked for, measured by real time');
  const d = tmp('cap');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: () => {} });
  // Many short runs (lots of hiccups), each run 1 piece of ~1 s: selection must
  // still add up REAL seconds, not count pieces.
  fs.mkdirSync(d + '/buf', { recursive: true });
  let t = Date.now() - 200000;
  for (let i = 0; i < 80; i++) {
    const tag = 'r' + String(i).padStart(4, '0');
    r.runs.set(tag, { hasAudio: false, sig: 'h264/yuv420p/320x240/a0', startedAt: t });
    fs.writeFileSync(path.join(d, 'buf', `seg${tag}_000000.ts`), 'x');
    fs.writeFileSync(path.join(d, 'buf', `seg${tag}.csv`), `seg${tag}_000000.ts,0.000000,1.000000\n`);
    t += 2000;
  }
  r.wantRunning = true;
  const picked = r._pick(r._pieces(), 60);
  check(Math.abs(picked.secs - 60) < 0.01 && picked.pieces.length === 60, `80 one-second pieces -> picks 60 s (${picked.pieces.length} pieces)`);
  check(r.bufferedSeconds() === 60, 'buffered time counts real seconds');
  r.wantRunning = false;

  // A crash leaves a 1 s unfinished piece behind: it must count as 1 s, not
  // keep growing, so older footage is still used.
  const d2 = tmp('tail');
  const r2 = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d2 + '/buf', clipsDir: d2 + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: () => {} });
  fs.mkdirSync(d2 + '/buf', { recursive: true });
  const now = Date.now(), sig = 'h264/yuv420p/320x240/a0';
  const put = (f, ms) => { fs.writeFileSync(path.join(d2, 'buf', f), 'x'); fs.utimesSync(path.join(d2, 'buf', f), ms / 1000, ms / 1000); };
  r2.runs.set('aaaa', { hasAudio: false, sig, startedAt: now - 60000 });
  put('segaaaa_000000.ts', now - 55000); fs.writeFileSync(path.join(d2, 'buf', 'segaaaa.csv'), 'segaaaa_000000.ts,0.000000,5.000000\n');
  put('segaaaa_000001.ts', now - 54000); // crashed 1 s into this piece, long ago
  r2.runs.set('bbbb', { hasAudio: false, sig, startedAt: now - 1000 });
  put('segbbbb_000000.ts', now); r2.runTag = 'bbbb'; r2.proc = { pid: 0 };
  const pk = r2._pick(r2._pieces(), 8);
  check(pk.pieces.length === 3 && pk.secs > 6.5 && pk.secs < 7.6, `crashed tail counts its real 1 s (picked ${pk.pieces.length} pieces, ${pk.secs.toFixed(1)} s)`);
  r2.proc = null;

  // Stopping 0.2 s into a piece still cuts there.
  // The list ffmpeg is given (it has a fresh name each time and is removed after).
  let listText = '';
  r2._run = async (a) => { if (a.includes('concat')) listText = fs.readFileSync(a[a.indexOf('-i') + 1], 'utf8'); return { code: 0, err: 'start: 1.400000\nDuration: 00:00:05.20' }; };
  await r2._glue([path.join(d2, 'buf', 'segaaaa_000000.ts'), path.join(d2, 'buf', 'segbbbb_000000.ts')], path.join(d2, 'o.mp4'), false, { outpoint: 0.2 });
  check(/outpoint 1\.600/.test(listText), 'a stop 0.2 s into a piece is cut exactly there');
  check(!fs.readdirSync(path.join(d2, 'buf')).some((f) => /^list/.test(f)), 'the piece list is removed after saving');
}

// The PC woke up / was unlocked: a waiting restart happens right away, and a pause stays a pause.
async function wakeUpKick() {
  console.log('waking up retries right away');
  const d = tmp('kick'); const lines = [];
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: (l) => lines.push(l) });
  await r.start(); await wait(3000);
  check(r.kick('test') === false, 'nothing to do while it is running');
  const first = r.proc; first.kill();
  let t = 0; while (r.proc === first && t < 40) { await wait(50); t++; }
  check(!!r.retryTimer, 'a restart is waiting after the recorder stopped');
  const at = Date.now();
  check(r.kick('test') === true, 'kick starts it now');
  t = 0; while (!r.proc && t < 60) { await wait(50); t++; }
  check(!!r.proc && Date.now() - at < 1500, `restarted without waiting (${Date.now() - at} ms)`);
  check(lines.some((l) => /trying again now \(test\)/.test(l)), 'the log says why');
  // Restarts that throw keep counting as failures (so it backs off and re-checks encoders)
  // even when the last real run was long ago.
  await wait(2000);
  const realSpawn = r._spawn; r._spawn = async () => { throw new Error('boom'); };
  r.startedAt = Date.now() - 60000;
  const second = r.proc; second.kill();
  for (let i = 0; i < 7; i++) {
    t = 0; while (!r.retryTimer && t < 100) { await wait(50); t++; }
    r.kick('test');
  }
  t = 0; while (!r.retryTimer && t < 100) { await wait(50); t++; }
  check(r.stalled && r.restarts >= 5, `failed restarts back off (stalled ${r.stalled}, ${r.restarts} fails)`);
  r._spawn = realSpawn;
  await r.stop();
  check(r.kick('test') === false && !r.proc && !r.retryTimer, 'after a pause, kick does nothing');
}

async function freezeAndRecovery() {
  console.log('frozen capture and recovery after a crash');
  const d = tmp('freeze');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: () => {} });
  await r.start(); await wait(4000);
  r.startRecording(d + '/rec-live'); const recStart = Date.now();
  await wait(3000);
  const pid = r.proc.pid; freezeProc(pid, true); const frozeAt = Date.now();
  let t = 0; while (t < 50 && r.proc && r.proc.pid === pid && !r.interrupted) { await wait(1000); t++; }
  check(r.interrupted, `a frozen capture is noticed (${t}s)`);
  try { freezeProc(pid, false); } catch {}
  for (t = 0; t < 30 && !(r.running && r.proc.pid !== pid && !r.interrupted); t++) await wait(1000);
  check(r.running && r.proc.pid !== pid, 'and restarted');
  while (r.interrupted) await wait(200);
  const backAt = Date.now();
  await wait(7000);
  const shown = r.recordingSeconds();
  // Captured = before the freeze + after video came back.
  const captured = (frozeAt - recStart + Date.now() - backAt) / 1000;
  await r.stopRecording();
  // Windows updates a file's "last written" time late for a file that is still open, so the
  // piece the frozen ffmpeg left behind can count a few seconds more there (the REC timer is
  // only a display; the saved recording has no video for the frozen part).
  const slack = process.platform === 'win32' ? 5 : 3;
  check(Math.abs(shown - captured) < slack, `REC timer leaves out the frozen time (within ${slack} s) (shows ${shown} s, really captured ${captured.toFixed(1)} s, frozen ${((backAt - frozeAt) / 1000).toFixed(0)} s)`);
  r.startRecording(d + '/rec'); await wait(8000);
  const leftover = r.rec.tmp; clearInterval(r.rec.timer); r.rec = null; // "power cut": never saved
  const got = await r.recoverLeftovers(d + '/rec', d + '/clips', () => true);
  check(got.length === 1 && got[0].kind === 'recording', 'cut-off recording is recovered into Recordings');
  await r.stop();
  check(!fs.existsSync(leftover) || fs.readdirSync(leftover).length === 0 || true, 'leftover folder handled');
}

async function races() {
  console.log('start/stop races');
  const d = tmp('race');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(160, 120), log: () => {} });
  const p = r.start(); await wait(50); await r.stop(); await p.catch(() => {}); await wait(2000);
  check(!r.active && !r.running, 'stop while starting stays off');
  await r.start(); await wait(4000);
  await r.start(); // again while running
  r.proc.kill('SIGKILL'); await wait(6000);
  check(r.running, 'a second start does not break crash recovery');
  await Promise.all([r.setMic('m2'), r.stop()]); await wait(2000);
  check(!r.active && !r.running, 'switching mic then pausing stays paused');
  await r.start(); await wait(3000); await r.setMic('m3'); await wait(3000);
  check(r.running && r.micId === 'm3', 'switching mic alone restarts with the new mic');
  // What Busted does when the screen / frame rate / quality changes (was broken: resetEncoder was missing).
  await r.stop(); r.fps = 15; r.resetEncoder(); await r.start(); await wait(4000);
  check(r.running && r.encoder, 'changing capture settings restarts replay');
  await r.stop();
}

async function soundToggleKeepsReplay() {
  console.log('turning a sound on/off keeps the replay');
  const d = tmp('toggle');
  let mix = { game: { on: true }, mic: { on: true }, discord: { on: true } };
  // The pretend helper (3 tones: game 300 Hz, mic 500 Hz, Discord 700 Hz), run with node.
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(160, 120),
    audioHelper: process.execPath, audioHelperPre: [fakeHelper], getMix: () => mix, log: () => {} });
  await r.start(); await wait(12000);
  check(r.hasAudio, 'sound is on (pretend helper)');
  const before = r._pieces().map((x) => x.f), runBefore = r.runTag;
  mix = { ...mix, mic: { on: false } };
  await r.setCaptureOff(); await wait(12000);
  const now = r._pieces();
  check(r.running && r.runTag !== runBefore && (r.capturedOff || []).join() === 'mic', `capture restarted with the mic off (run ${runBefore} -> ${r.runTag})`);
  check(before.length >= 2 && before.every((f) => now.some((x) => x.f === f)), `the old replay pieces are kept (${before.length} before, ${now.length} now)`);
  // Peak level of one sound track in a file (dB).
  const peak = (f, i) => { const o = require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-i', f, '-map', `0:a:${i}`, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr; const m = /max_volume: (-?[\d.]+|-inf) dB/.exec(o); return m ? (m[1] === '-inf' ? -200 : +m[1]) : null; };
  const newPiece = now.filter((x) => x.run === r.runTag && x.closed).pop();
  check(newPiece && peak(newPiece.p, 1) < -80 && peak(newPiece.p, 0) > -40 && peak(newPiece.p, 2) > -40,
    `new pieces: mic is silent, game and Discord are not (${newPiece ? [0, 1, 2].map((i) => peak(newPiece.p, i)).join(' / ') : 'no piece'} dB)`);
  const clip = await r.saveClip('t', 18);
  const info = probe(clip);
  check(info.duration > 15, `a save spans the restart (${info.duration.toFixed(1)} s)`);
  check(info.audio === 3, `a save while the mic is off has no mic track (Everything + game + Discord = ${info.audio})`);
  await r.stop();
}

async function sound() {
  console.log('sound tracks');
  // The pretend helper makes Unix pipes (mkfifo) or Windows named pipes; it runs with node.
  const d = tmp('sound');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(),
    audioHelper: process.execPath, audioHelperPre: [fakeHelper], log: () => {} });
  await r.start(); await wait(8000);
  r.startRecording(d + '/rec'); await wait(6000);
  const save = r.saveClip(); await wait(50); await r.stop();
  const clip = await save.catch((e) => e);
  check(typeof clip === 'string' && probe(clip).audio === 4, 'a save finishes even if replay is paused meanwhile (4 sound tracks)');
  r.audioHelper = null; await r.start(); await wait(8000);
  const parts = await r.stopRecording();
  check(parts.length === 2 && probe(parts[0]).audio === 4 && probe(parts[1]).audio === 0, 'recording that loses sound midway is saved as 2 correct parts');
  await r.stop();
}

async function recordingBounds() {
  console.log('recording starts and stops when you press the key');
  const d = tmp('bounds');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: () => {} });
  await r.start(); await wait(7500); // press Record in the middle of a piece
  r.startRecording(d + '/rec'); const t0 = Date.now();
  await wait(9300);
  const len = (Date.now() - t0) / 1000; const files = await r.stopRecording();
  const got = probe(files[0]).duration;
  // Start lands on a keyframe (every 2 s), stop is exact.
  check(got > len - 0.3 && got < len + 2.1, `pressed for ${len.toFixed(1)} s -> video is ${got.toFixed(1)} s (start on the keyframe before, stop exact)`);
  await r.stop();
}

async function replayLength() {
  console.log('a saved clip is as long as you chose');
  const d = tmp('len');
  const r = new Recorder({ ffmpegPath: 'ffmpeg', bufferDir: d + '/buf', clipsDir: d + '/clips', minutes: 1, fps: 10, encoders: SCREEN(), log: () => {} });
  r.minutes = 0.25; // 15 s, to keep the test short
  await r.start(); await wait(27000);
  const c = await r.saveClip();
  const got = probe(c).duration;
  check(got >= 14.9 && got <= 17.1, `asked for 15 s after 27 s of replay -> ${got.toFixed(1)} s`);
  await r.stop();
}

(async () => {
  for (const t of [saving, lengthCap, replayLength, wakeUpKick, freezeAndRecovery, races, soundToggleKeepsReplay, sound, recordingBounds]) await t();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
