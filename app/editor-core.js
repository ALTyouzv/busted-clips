// Busted — quick editor engine: trim, slow-mo part, caption, sound levels.
// Builds one ffmpeg command for the export. Pure Node.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Encoder settings for exporting edited video (frames come from the CPU).
// kbps: aim for this video bitrate (used when the file must fit a size).
function exportCodec(encId, kbps) {
  if (kbps) {
    const b = `${Math.round(kbps)}k`, buf = `${Math.round(kbps * 2)}k`;
    switch (encId) {
      case 'nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-b:v', b, '-maxrate', b, '-bufsize', buf, '-pix_fmt', 'yuv420p'];
      case 'amf': return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'vbr_peak', '-b:v', b, '-maxrate', b, '-pix_fmt', 'yuv420p'];
      case 'qsv': return ['-c:v', 'h264_qsv', '-b:v', b, '-maxrate', b, '-bufsize', buf, '-pix_fmt', 'nv12'];
      default: return ['-c:v', 'libx264', '-preset', 'veryfast', '-b:v', b, '-maxrate', b, '-bufsize', buf, '-pix_fmt', 'yuv420p'];
    }
  }
  switch (encId) {
    case 'nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '20', '-b:v', '0', '-pix_fmt', 'yuv420p'];
    case 'amf': return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '21', '-pix_fmt', 'yuv420p'];
    case 'qsv': return ['-c:v', 'h264_qsv', '-global_quality', '21', '-pix_fmt', 'nv12'];
    default: return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
  }
}

// Runs ffmpeg. `jobs` (a Set) lets the owner stop it, e.g. when the editor closes.
function run(ffmpeg, args, onProgress, total, jobs, timeoutMs) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(ffmpeg, args, { windowsHide: true }); } catch (e) { resolve({ code: -1, err: String(e) }); return; }
    for (const s of [p.stdin, p.stdout, p.stderr]) if (s) s.on('error', () => {});
    if (jobs) jobs.add(p);
    let timedOut = false;
    const t = timeoutMs ? setTimeout(() => { timedOut = true; try { p.kill(); } catch {} }, timeoutMs) : null;
    let err = '', out = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    p.stdout.on('data', (d) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i).trim(); out = out.slice(i + 1);
        const m = line.match(/^out_time_us=(\d+)/);
        if (m && onProgress && total) onProgress(Math.min(1, Number(m[1]) / 1e6 / total));
      }
    });
    let settled = false;
    const done = (code, extra) => {
      if (settled) return; settled = true;
      if (t) clearTimeout(t);
      if (jobs) jobs.delete(p);
      if (p.cancelled) code = null; // stopped on purpose (ffmpeg itself exits "normally" then)
      resolve({ code, err: err + (extra || '') + (timedOut ? '\n(took too long and was stopped)' : '') });
    };
    p.on('error', (e) => done(-1, '\n' + e.message));
    p.on('close', (code) => done(code));
  });
}
const lastLine = (err) => String(err || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || 'unknown error';

// Pull each separate sound track out to a .wav so the editor can preview
// volume changes live.
async function extractTracks(ffmpeg, file, tracks, tmpDir, jobs) {
  const extra = (tracks || []).filter((t) => t.index > 0);
  if (!extra.length) return [];
  fs.mkdirSync(tmpDir, { recursive: true });
  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...SAFE_IN, '-i', file];
  const outs = extra.map((t) => {
    const f = path.join(tmpDir, `track${t.index}.wav`);
    args.push('-map', `0:a:${t.index}`, '-vn', '-ac', '2', '-ar', '48000', f);
    return { ...t, wav: f };
  });
  const r = await run(ffmpeg, args, null, 0, jobs, 5 * 60 * 1000);
  if (r.code !== 0) throw new Error('Could not read sound tracks: ' + lastLine(r.err));
  return outs;
}

// Make a path safe inside an ffmpeg filter option.
function filterPath(p) {
  return "'" + p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\''") + "'";
}

function findFont() {
  const candidates = ['C:/Windows/Fonts/arialbd.ttf', 'C:/Windows/Fonts/segoeuib.ttf', 'C:/Windows/Fonts/arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf'];
  return candidates.find((f) => fs.existsSync(f)) || null;
}

const f3 = (x) => Number(x).toFixed(3);
const limits = require('./limits');
const { SAFE_IN } = require('./library');

// opts: { file, out, encId, duration, start, end, slow: {from, to, speed} | null,
//         text: {value, pos: 'top'|'bottom', size: 's'|'m'|'l'} | null,
//         tracks: [{index, vol(0..2), on}], tmpDir,
//         crop: {x: 0..1, mode: 'fill'|'fit'} | null (9:16; x = where the fill frame sits, 0 = left edge) }
// If the export fails or is stopped, its half-written file is deleted.
async function exportEdit(ffmpeg, opts, onProgress) {
  try { return await exportEditNow(ffmpeg, opts, onProgress); }
  catch (e) { if (opts && opts.out) { try { fs.rmSync(opts.out, { force: true }); } catch {} } throw e; }
}
async function exportEditNow(ffmpeg, opts, onProgress) {
  const num = (x, d) => (Number.isFinite(Number(x)) ? Number(x) : d);
  const duration = num(opts.duration, 0);
  if (!(duration > 0)) throw new Error('Could not tell how long this video is.');
  const start = Math.max(0, num(opts.start, 0));
  const end = Math.min(duration, num(opts.end, duration));
  if (!(end - start > 0.2)) throw new Error('The selected part is too short.');

  // Pieces of the timeline: normal / slow / normal.
  const parts = [];
  const slow = opts.slow && typeof opts.slow === 'object'
    ? { from: num(opts.slow.from, 0), to: num(opts.slow.to, 0), speed: Math.min(1, Math.max(0.1, num(opts.slow.speed, 0.5))) }
    : null;
  if (slow && slow.to > slow.from && slow.from < end && slow.to > start) {
    const s0 = Math.max(start, slow.from), s1 = Math.min(end, slow.to);
    // Keep every bit of the chosen part (only skip slivers shorter than one frame).
    if (s0 - start > 0.001) parts.push({ a: start, b: s0, speed: 1 });
    parts.push({ a: s0, b: s1, speed: slow.speed });
    if (end - s1 > 0.001) parts.push({ a: s1, b: end, speed: 1 });
  } else {
    parts.push({ a: start, b: end, speed: 1 });
  }
  const outDuration = parts.reduce((n, p) => n + (p.b - p.a) / p.speed, 0);

  const g = [];
  const n = parts.length;
  // Sound: mix the chosen tracks with their volumes.
  const live = (Array.isArray(opts.tracks) ? opts.tracks : [])
    .map((t) => ({ index: Math.floor(num(t && t.index, -1)), vol: Math.min(2, Math.max(0, num(t && t.vol, 1))), on: !!(t && t.on) }))
    .filter((t) => t.on && t.vol > 0 && t.index >= 0 && t.index < 16)
    .filter((t, i, all) => all.findIndex((u) => u.index === t.index) === i); // each track once
  let haveAudio = live.length > 0;
  if (haveAudio) {
    live.forEach((t, i) => g.push(`[0:a:${t.index}]volume=${f3(t.vol)}[s${i}]`));
    g.push(live.length > 1
      ? `${live.map((_, i) => `[s${i}]`).join('')}amix=inputs=${live.length}:normalize=0:duration=longest,alimiter=limit=0.95[am]`
      : `[s0]anull[am]`);
  }
  // Video (and sound) split into the parts.
  g.push(n > 1 ? `[0:v]split=${n}${parts.map((_, i) => `[vi${i}]`).join('')}` : `[0:v]null[vi0]`);
  if (haveAudio) g.push(n > 1 ? `[am]asplit=${n}${parts.map((_, i) => `[ai${i}]`).join('')}` : `[am]anull[ai0]`);
  parts.forEach((p, i) => {
    const vpts = p.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${p.speed}`;
    g.push(`[vi${i}]trim=start=${f3(p.a)}:end=${f3(p.b)},setpts=${vpts}[vp${i}]`);
    if (haveAudio) {
      let tempo = '';
      let sp = p.speed;
      while (sp < 0.999) { const step = Math.max(0.5, sp); tempo += `,atempo=${f3(step)}`; sp /= step; }
      g.push(`[ai${i}]atrim=start=${f3(p.a)}:end=${f3(p.b)},asetpts=PTS-STARTPTS${tempo}[ap${i}]`);
    }
  });
  if (n > 1) {
    const ins = parts.map((_, i) => haveAudio ? `[vp${i}][ap${i}]` : `[vp${i}]`).join('');
    g.push(`${ins}concat=n=${n}:v=1:a=${haveAudio ? 1 : 0}${haveAudio ? '[vc][ac]' : '[vc]'}`);
  } else {
    g.push(`[vp0]null[vc]`);
    if (haveAudio) g.push(`[ap0]anull[ac]`);
  }
  // Vertical 9:16, two ways:
  //  - 'fill': the biggest 9:16 frame that fits (wide videos keep full height, tall ones lose top and bottom).
  //  - 'fit':  the WHOLE video, shrunk to the frame's width, on a blurred, darker copy of itself
  //            (like a Twitch clip made vertical). Always 1080x1920.
  let vIn = '[vc]';
  const crop = opts.crop && typeof opts.crop === 'object' ? Math.min(1, Math.max(0, num(opts.crop.x, 0.5))) : null;
  const fit = crop !== null && opts.crop.mode === 'fit';
  if (crop !== null) {
    // Square pixels first, so the frame matches what you see (some videos store wide or tall pixels).
    g.push('[vc]scale=w=trunc(iw*if(gt(sar\\,0)\\,sar\\,1)/2)*2:h=ih,setsar=1[vsq]');
  }
  if (fit) {
    // The background is blurred small (cheap), then scaled up.
    g.push('[vsq]split=2[vbk][vfr]');
    g.push('[vbk]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=1080:1920,eq=brightness=-0.12,setsar=1[vbg]');
    g.push('[vfr]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[vfg]');
    g.push('[vbg][vfg]overlay=x=(W-w)/2:y=(H-h)/2[vcr]');
    vIn = '[vcr]';
  } else if (crop !== null) {
    g.push(`[vsq]crop=w=trunc(min(iw\\,ih*9/16)/2)*2:h=trunc(min(ih\\,iw*16/9)/2)*2:x=(iw-ow)*${f3(crop)}:y=(ih-oh)/2[vcr]`);
    vIn = '[vcr]';
  }
  // Has to fit a size (e.g. for Discord): pick bitrate, and shrink the picture
  // when the bitrate is low so it still looks clean.
  let kbps = 0, audioKbps = 192;
  const targetMB = Number(opts.targetMB) > 0 ? Number(opts.targetMB) : 0;
  if (targetMB) {
    audioKbps = haveAudio ? 128 : 0;
    // Same rule the pages show before you export (limits.js).
    if (!limits.fits(targetMB, outDuration, haveAudio)) {
      throw new Error(`Too long to fit in ${targetMB} MB. Trim it to about ${limits.maxSecondsFor(targetMB, haveAudio)} seconds or pick a bigger size.`);
    }
    const totalKbps = (targetMB * 8000 * limits.KEEP) / outDuration; // 6% kept free for the file's own overhead
    kbps = totalKbps - audioKbps;
    if (haveAudio && kbps < 600) { audioKbps = 64; kbps = totalKbps - audioKbps; }
  }
  // Caption, drawn at full size (before any shrinking below), so it fits the same as in the editor.
  let vOut = vIn;
  if (opts.text && typeof opts.text.value === 'string' && opts.text.value.trim()) {
    const font = findFont();
    fs.mkdirSync(opts.tmpDir, { recursive: true });
    const tf = path.join(opts.tmpDir, `caption-${Date.now().toString(36)}.txt`);
    fs.writeFileSync(tf, opts.text.value.trim().slice(0, 200));
    const size = { s: 18, m: 12, l: 8 }[opts.text.size] || 12;
    // One line, made smaller when it's too wide: the editor measures it (same font) and sends the factor.
    const shrink = Math.min(1, Math.max(0.02, num(opts.text.fit, 1)));
    const fsz = crop !== null ? `w/${f3(size * 0.75 / shrink)}` : `h/${f3(size / shrink)}`; // a tall frame sizes text by its width
    const y = opts.text.pos === 'top' ? 'h*0.07' : 'h-th-h*0.08';
    g.push(`${vOut}drawtext=${font ? 'fontfile=' + filterPath(font) + ':' : ''}textfile=${filterPath(tf)}:expansion=none:fontsize=${fsz}:fontcolor=white:borderw=5:bordercolor=black@0.85:x=(w-tw)/2:y=${y}[vt]`);
    vOut = '[vt]';
  }
  if (targetMB) {
    const h = kbps >= 6000 ? 1080 : kbps >= 2500 ? 720 : kbps >= 1000 ? 540 : 360;
    g.push(`${vOut}scale=-2:'min(ih,${h})'${kbps < 1500 ? ',fps=30' : ''}[vsz]`);
    vOut = '[vsz]';
  }

  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-progress', 'pipe:1', '-nostats',
    ...SAFE_IN, '-i', opts.file, '-filter_complex', g.join(';'), '-map', vOut];
  if (haveAudio) args.push('-map', '[ac]', '-c:a', 'aac', '-b:a', `${audioKbps}k`);
  const head = args.slice();
  const withCodec = (enc, k) => [...head, ...exportCodec(enc, k), '-movflags', '+faststart', opts.out];

  let enc = opts.encId || 'x264';
  // No export runs forever: generous for the CPU (slow motion, long clips), still bounded.
  const deadline = Math.max(10 * 60 * 1000, outDuration * 20 * 1000);
  let r = await run(ffmpeg, withCodec(enc, kbps), onProgress, outDuration, opts.jobs, deadline);
  if (r.code !== 0 && r.code !== null && enc !== 'x264') {
    // Graphics card refused this export: try again on the CPU.
    enc = 'x264';
    r = await run(ffmpeg, withCodec(enc, kbps), onProgress, outDuration, opts.jobs, deadline);
  }
  if (r.code === null) throw new Error('Export was stopped.');
  if (r.code !== 0) throw new Error('Export failed: ' + lastLine(r.err));
  if (targetMB) {
    // Encoders can overshoot a little: if it's too big, once more a bit smaller.
    const limit = targetMB * 1000 * 1000;
    let size = 0; try { size = fs.statSync(opts.out).size; } catch {}
    if (size > limit) {
      kbps = kbps * (limit / size) * 0.9;
      r = await run(ffmpeg, withCodec(enc, kbps), onProgress, outDuration, opts.jobs, deadline);
      if (r.code === null) throw new Error('Export was stopped.');
      try { size = fs.statSync(opts.out).size; } catch {}
      if (r.code !== 0 || size > limit) throw new Error(`Could not get it under ${targetMB} MB. Try trimming it shorter.`);
    }
  }
  return { out: opts.out, duration: outDuration };
}

// Stop every job in a set on purpose (Stop button, editor closed, quitting).
function cancelJobs(jobs) {
  for (const j of jobs || []) { j.cancelled = true; try { j.kill(); } catch {} }
}

module.exports = { exportEdit, extractTracks, exportCodec, cancelJobs };
