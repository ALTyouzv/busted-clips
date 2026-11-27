// Editor engine: silent clips, sound tracks, captions with %, bad input, size targets.
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const { APP, tmp, probe, check } = require('./helpers');
const { exportEdit, extractTracks, cancelJobs } = require(path.join(APP, 'editor-core.js'));
const { Library } = require(path.join(APP, 'library.js'));
const { gameName } = require(path.join(APP, 'games.js'));
const ff = (a) => spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
(async () => {
  const D = tmp('editor');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:d=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', D + '/silent.mp4']);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:d=6', ...['300', '500', '700'].flatMap((f) => ['-f', 'lavfi', '-i', `sine=f=${f}:d=6`]),
    '-filter_complex', '[1:a][2:a][3:a]amix=inputs=3[m]', '-map', '0:v', '-map', '[m]', '-map', '1:a', '-map', '2:a', '-map', '3:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-metadata:s:a:0', 'handler_name=Everything', '-metadata:s:a:1', 'handler_name=Game', '-metadata:s:a:2', 'handler_name=Me (mic)', '-metadata:s:a:3', 'handler_name=Discord', D + '/multi.mp4']);
  fs.writeFileSync(D + '/broken.mp4', 'not a video');
  const lib = new Library({ ffmpegPath: 'ffmpeg', dataDir: D + '/data', getClipsDir: () => D, log: () => {} });
  const si = await lib.probe(D + '/silent.mp4'), mi = await lib.probe(D + '/multi.mp4');
  check(si.tracks.length === 0, 'silent clip has no sound tracks');
  check(mi.tracks.map((t) => t.key).join() === 'mix,game,mic,discord', 'track names read from the file');
  check(await lib.probe(D + '/broken.mp4').then(() => false, () => true), 'a damaged file is reported, not treated as silent');
  let r = await exportEdit('ffmpeg', { file: D + '/silent.mp4', out: D + '/o1.mp4', encId: 'x264', duration: 6, start: 0.5, end: 5, slow: { from: 1, to: 2, speed: 0.5 }, text: { value: 'won 100% of fights', pos: 'top', size: 'm' }, tracks: [], tmpDir: D + '/t' }, () => {});
  check(Math.abs(probe(r.out).duration - 5.5) < 0.2, 'silent clip exports (trim + slow-mo + "100%" caption)');
  const jobs = new Set();
  const w = await extractTracks('ffmpeg', D + '/multi.mp4', mi.tracks, D + '/t', jobs);
  check(w.length === 3 && jobs.size === 0, 'separate sounds extracted, no job left running');
  r = await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/o2.mp4', encId: 'nvenc', duration: 6, start: 0, end: 6, slow: { from: 2, to: 3, speed: 0.25 }, tracks: [{ index: 1, vol: 1.5, on: true }, { index: 2, vol: 1, on: true }], tmpDir: D + '/t' }, () => {});
  check(Math.abs(probe(r.out).duration - 9) < 0.2 && probe(r.out).audio === 1, 'multi-track export (GPU encoder missing -> CPU fallback)');
  const t0 = Date.now();
  r = await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/o3.mp4', encId: 'x264', duration: 6, start: 'x', end: 99, slow: { from: 1, to: 2, speed: -5 }, tracks: [{ index: '0]evil', vol: 'loud', on: true }], tmpDir: D + '/t' }, () => {});
  check(Date.now() - t0 < 20000, 'hostile export options are cleaned (no hang, no filter injection)');
  // 9:16 'fill' cuts a frame out; 'fit' keeps the whole video on a blurred copy of itself.
  r = await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/vfill.mp4', encId: 'x264', duration: 6, start: 0, end: 2, tracks: [], tmpDir: D + '/t', crop: { x: 0, mode: 'fill' } }, () => {});
  check(/ 202x360[ ,]/.test(probe(r.out).text), '9:16 fill crops a frame out of the video');
  r = await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/vfit.mp4', encId: 'x264', duration: 6, start: 0, end: 2, tracks: [], tmpDir: D + '/t', text: { value: 'gg', pos: 'top', size: 'm' }, crop: { x: 0.3, mode: 'fit' } }, () => {});
  check(/ 1080x1920[ ,]/.test(probe(r.out).text), '9:16 fit makes a 1080x1920 video');
  // The whole 640x360 picture is in the middle (1080x608 at y 656), compared with the source.
  const ps = spawnSync('ffmpeg', ['-hide_banner', '-i', r.out, '-i', D + '/multi.mp4', '-lavfi', '[0:v]trim=end=1,setpts=PTS-STARTPTS,crop=1080:600:0:660[a];[1:v]trim=end=1,setpts=PTS-STARTPTS,scale=1080:608,crop=1080:600:0:4[b];[a][b]psnr', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const psnr = Number((/average:([\d.]+|inf)/.exec(ps) || [])[1]);
  check(psnr > 22, `9:16 fit keeps the whole picture (PSNR ${psnr})`);
  // Above it is the blurred copy, not black bars.
  const top = spawnSync('ffmpeg', ['-hide_banner', '-i', r.out, '-vf', 'trim=end=1,crop=1080:400:0:100,signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const yavg = Number((/YAVG=([\d.]+)/.exec(top) || [])[1]);
  check(yavg > 30, `9:16 fit fills the top with a blurred copy (brightness ${yavg})`);
  // Videos with non-square pixels (720x576 shown as 4:3) keep their shape in 9:16.
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=720x576:rate=25:d=2,setsar=16/15', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', D + '/sar.mp4']);
  r = await exportEdit('ffmpeg', { file: D + '/sar.mp4', out: D + '/vsar.mp4', encId: 'x264', duration: 2, start: 0, end: 2, tracks: [], tmpDir: D + '/t', crop: { x: 0.5, mode: 'fill' } }, () => {});
  check(/ 324x576[ ,]/.test(probe(r.out).text), '9:16 uses the shape you see, not the stored pixels');
  r = await exportEdit('ffmpeg', { file: D + '/sar.mp4', out: D + '/vsarfit.mp4', encId: 'x264', duration: 2, start: 0, end: 2, tracks: [], tmpDir: D + '/t', crop: { x: 0.5, mode: 'fit' }, text: { value: 'a very long caption that would never fit on one line at this size', pos: 'bottom', size: 'l', fit: 0.4 } }, () => {});
  check(/ 1080x1920[ ,]/.test(probe(r.out).text), '9:16 fit with non-square pixels and a shrunk caption exports');
  // Its picture is 1080x810 (4:3), not 1080x864 (the stored 5:4): compare the middle with the source shown as 4:3.
  const ps2 = spawnSync('ffmpeg', ['-hide_banner', '-i', r.out, '-i', D + '/sar.mp4', '-lavfi', '[0:v]trim=end=1,setpts=PTS-STARTPTS,crop=1080:780:0:570[a];[1:v]trim=end=1,setpts=PTS-STARTPTS,scale=1080:810,setsar=1,crop=1080:780:0:15[b];[a][b]psnr', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const psnr2 = Number((/average:([\d.]+|inf)/.exec(ps2) || [])[1]);
  check(psnr2 > 28, `9:16 fit keeps the 4:3 shape of non-square pixels (PSNR ${psnr2})`);
  r = await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/vfitmb.mp4', encId: 'x264', duration: 6, start: 0, end: 6, tracks: [{ index: 0, vol: 1, on: true }], tmpDir: D + '/t', targetMB: 10, crop: { x: 0.5, mode: 'fit' }, text: { value: 'W'.repeat(75), pos: 'top', size: 'l', fit: 0.07 } }, () => {});
  check(fs.statSync(r.out).size <= 10e6 && /x1920[ ,]|x1080[ ,]|x720[ ,]|x540[ ,]|x360[ ,]/.test(probe(r.out).text), '9:16 fit + size target + long caption exports (caption drawn before shrinking)');
  for (const mb of [10, 25]) {
    r = await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: `${D}/s${mb}.mp4`, encId: 'x264', duration: 6, start: 0, end: 6, tracks: [{ index: 0, vol: 1, on: true }], tmpDir: D + '/t', targetMB: mb }, () => {});
    check(fs.statSync(r.out).size <= mb * 1e6, `size target ${mb} MB respected (${(fs.statSync(r.out).size / 1e6).toFixed(2)} MB)`);
  }
  check(await exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/x.mp4', duration: 3600, start: 0, end: 3600, tracks: [], encId: 'x264', tmpDir: D + '/t', targetMB: 10 }).then(() => false, (e) => /Too long/.test(e.message)), 'impossible size says so');
  // Stopping an export (e.g. "Stop export" or closing the editor)
  const kj = new Set();
  const p = exportEdit('ffmpeg', { file: D + '/multi.mp4', out: D + '/k.mp4', encId: 'x264', duration: 6, start: 0, end: 6, slow: { from: 0, to: 6, speed: 0.1 }, tracks: [], tmpDir: D + '/t', jobs: kj }, () => {});
  // Stop it as soon as its ffmpeg is running (a fixed delay was too late on fast PCs).
  (function stopWhenRunning() { if (kj.size) cancelJobs(kj); else setImmediate(stopWhenRunning); })();
  check(await p.then(() => false, (e) => /stopped/i.test(e.message)), 'stopping an export reports "stopped"');
  check(!fs.existsSync(D + '/k.mp4'), 'and its half-written file is deleted');
  // Disk space rules, with a pretend disk.
  const disk = require(path.join(APP, 'disk.js'));
  const fakeDisk = (gb) => () => ({ bavail: gb * 1024 ** 3 / 4096, bsize: 4096 });
  const st = (gb) => disk.diskStatus([D], fakeDisk(gb));
  check(!st(50).low && !st(50).full, '50 GB free: fine');
  check(st(3).low && !st(3).full, '3 GB free: warn');
  check(st(1).full, '1 GB free: replay pauses');
  check(disk.enoughSpaceFor(D, 1 * 1024 ** 3, fakeDisk(10)) && !disk.enoughSpaceFor(D, 9.5 * 1024 ** 3, fakeDisk(10)), 'refuses a save that would fill the disk');
  check(disk.diskStatus([D], () => { throw new Error('no'); }).free === null, 'unknown disk does not block anything');
  check(gameName('VALORANT-Win64-Shipping.exe', '') === 'Valorant' && gameName('explorer.exe', 'x') === null && gameName('javaw.exe', 'Minecraft 1.21') === 'Minecraft', 'game names');
  check(gameName('claude.exe', 'Claude') === null && gameName('chrome.exe', 'YouTube') === null && gameName('Spotify.exe', 'x') === null, 'everyday apps are not games');
  check(gameName('Hades.exe', 'Hades') === 'Hades' && gameName('cod.exe', '') === 'Call of Duty' && gameName('DOOMx64vk.exe', '') === 'DOOM' && gameName('java.exe', 'Slay the Spire') === 'Slay the Spire', 'known games get their names');
  check(gameName('NewThing.exe', 'Neon Rider') === 'Neon Rider', 'an unknown game keeps its window title');
  const limits = require(path.join(APP, 'limits.js'));
  check(limits.maxSecondsFor(10, true) === 284 && limits.fits(10, 284, true) && !limits.fits(10, 285, true) && limits.maxSecondsFor(10, false) === 376 && limits.fits(0, 1e6, true), 'size limits: 10 MB fits 4:44 with sound, 6:16 without');
  // Links in the clips folder are never followed (security audit 2026-11).
  {
    const { ownDir } = require(path.join(APP, 'recorder.js'));
    const L = tmp('lnk'), outside = tmp('outside');
    fs.mkdirSync(L + '/clips', { recursive: true });
    ff(['-f', 'lavfi', '-i', 'testsrc=d=1:s=160x120', '-pix_fmt', 'yuv420p', outside + '/secret.mp4']);
    fs.symlinkSync(outside, L + '/clips/Edits', 'junction');
    let refused = false; try { ownDir(L + '/clips/Edits'); } catch { refused = true; }
    check(refused, 'a linked Edits folder is refused for saving');
    ff(['-f', 'lavfi', '-i', 'testsrc=d=1:s=160x120', '-f', 'mpegts', L + '/clips/fake.mp4']); // not really an MP4
    const lib2 = new Library({ ffmpegPath: 'ffmpeg', dataDir: L + '/data', getClipsDir: () => L + '/clips', log: () => {} });
    const names = lib2.list().map((x) => x.name);
    check(!names.includes('secret'), 'the library does not list videos behind a link');
    check(await lib2.probe(L + '/clips/fake.mp4').then(() => false, () => true), 'a file that only looks like an MP4 is not read');
    check(await lib2.probe(outside + '/secret.mp4').then((m) => m.duration > 0, () => false), 'a real MP4 still reads fine');
    lib2.killAll();
    // A saved clips folder that is a junction becomes its real folder (Library and checks agree).
    const { realDir } = require(path.join(APP, 'library.js'));
    fs.symlinkSync(outside, L + '/linkedRoot', 'junction');
    check(realDir(L + '/linkedRoot').toLowerCase() === fs.realpathSync.native(outside).toLowerCase() && realDir(L + '/missing') === L + '/missing', 'a clips folder saved as a link is used as its real folder');
  }
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
