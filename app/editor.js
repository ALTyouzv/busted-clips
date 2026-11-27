// Busted — script for editor.html (kept out of the page so the page can forbid inline code).
const $ = (id) => document.getElementById(id);
const v = $('v');
let data = null, dur = 0, inT = 0, outT = 0, slow = null, speed = 0.5, capPos = 'bottom', capSize = 'm';
let exporting = false, vert = false, cropX = 0.5; // cropX: where the 9:16 frame sits, 0 = left edge, 1 = right edge
let fitMode = 'fit'; // 9:16: 'fit' = the whole video on a blurred copy of itself, 'fill' = zoom in (crop)
const audios = []; // { index, el, vol, on }
let mainTrack = { index: 0, vol: 1, on: true }; // used when the clip has only one sound track

const fmt = (s) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60), x = (s % 60); return `${m}:${x.toFixed(1).padStart(4, '0')}`; };
const fmtS = (s) => { s = Math.round(s || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
// "1:05.3", "65.3" or "65" -> seconds (NaN if it isn't a time)
const parseT = (txt) => {
  const m = String(txt).trim().match(/^(?:(\d+):)?(\d+(?:\.\d*)?)$/);
  return m ? (Number(m[1] || 0) * 60 + Number(m[2])) : NaN;
};

async function load() {
  try { data = await busted.editorLoad(); } catch (e) { $('title').textContent = 'Could not open this video'; $('subtitle').textContent = e.message; return; }
  $('title').textContent = data.name;
  document.title = 'Busted — ' + data.name;
  $('outName').value = data.name + ' edit';
  v.src = data.url;
  buildTracks();
  // The video is ready to watch now; the separate sounds come a moment later.
  if (data.tracksPending) {
    $('soundHint').textContent = 'Getting the separate sounds ready…';
    let r;
    try { r = await busted.editorTracks(); } catch (e) { r = { tracks: [], tracksError: 'Could not split the sounds.' }; }
    data.tracksError = r.tracksError || null;
    pendingTracks = r.tracks;
    installTracks();
  }
}
// Switch to the separate sounds once they're ready, keeping what you already
// set on the overall volume. Waits while an export is in progress.
let pendingTracks = null;
function installTracks() {
  if (!pendingTracks) return;
  if (exporting) return; // after the export is done
  const list = pendingTracks; pendingTracks = null;
  if (list.length) {
    for (const t of list) {
      const el = new Audio(t.url); el.preload = 'auto';
      el.onerror = () => { $('soundHint').textContent = 'One of the separate sounds could not be loaded for the preview. Export still uses the original video.'; };
      audios.push({ index: t.index, key: t.key, title: t.title, el, vol: mainTrack.vol, on: mainTrack.on });
    }
    v.muted = true; // from now on the sound comes from the separate tracks
    syncVolumes(); syncAudio(true);
  }
  buildTracks();
}
v.addEventListener('error', () => { $('subtitle').textContent = 'This video could not be played. It may be damaged or still being saved.'; });
v.addEventListener('loadedmetadata', () => {
  dur = v.duration || (data.info && data.info.duration) || 0;
  inT = 0; outT = dur;
  $('subtitle').textContent = `${fmtS(dur)} long${data.info.width ? ` · ${data.info.width}×${data.info.height}` : ''}`;
  buildTicks(); draw(); layoutCrop();
});

// ---------- sound tracks ----------
const NAMES = { game: ['PC sound', 'Game and everything except Discord'], mic: ['You', 'Your mic'], discord: ['Discord', 'Your friends'] };
const escH = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clipHasSound = () => !!(data && data.info && Array.isArray(data.info.tracks) && data.info.tracks.length);
function buildTracks() {
  const list = $('trackList'); list.innerHTML = '';
  if (!audios.length && !clipHasSound()) {
    $('soundHint').textContent = 'This video has no sound, so it will be exported without sound.';
    return;
  }
  const items = audios.length ? audios : [mainTrack];
  for (const t of items) {
    const label = escH((NAMES[t.key] || [t.title || 'Sound'])[0]);
    const r = document.createElement('div'); r.className = 'trk';
    const pct = Math.round(t.vol * 100);
    r.innerHTML = `<input type="checkbox" ${t.on ? 'checked' : ''} aria-label="${label} on/off"><span>${label}</span><input type="range" min="0" max="200" step="5" value="${pct}" aria-label="${label} volume"><span class="v">${pct}%</span>`;
    const [chk, , range, val] = r.children;
    range.disabled = !t.on;
    const apply = () => { t.on = chk.checked; t.vol = Number(range.value) / 100; val.textContent = range.value + '%'; range.disabled = !t.on; syncVolumes(); draw(); };
    chk.onchange = apply; range.oninput = apply;
    list.appendChild(r);
  }
  $('soundHint').textContent = data && data.tracksError ? data.tracksError
    : audios.length
      ? 'Mute or turn down each sound. The preview tops out at 100%; louder than that applies when you export.'
      : 'This video has one sound track, so you can only change its overall volume.';
}
function syncVolumes() {
  if (audios.length) for (const a of audios) a.el.volume = a.on ? Math.min(1, a.vol) : 0;
  else { v.muted = !mainTrack.on; v.volume = Math.min(1, mainTrack.vol); }
}

// ---------- playback (keeps the separate sounds in step with the video) ----------
function rateAt(t) { return slow && t >= slow.from && t < slow.to ? speed : 1; }
function syncAudio(force) {
  for (const a of audios) {
    if (force || Math.abs(a.el.currentTime - v.currentTime) > 0.12) a.el.currentTime = v.currentTime;
    a.el.playbackRate = v.playbackRate;
    if (!v.paused && a.el.paused) a.el.play().catch(() => {});
    if (v.paused && !a.el.paused) a.el.pause();
  }
}
function setPlayIcon() { $('playIcon').innerHTML = v.paused ? '<path d="M8 5v14l11-7z"></path>' : '<path d="M7 5h4v14H7zM13 5h4v14h-4z"></path>'; $('play').setAttribute('aria-label', v.paused ? 'Play' : 'Pause'); }
function togglePlay() {
  if (v.paused) { if (v.currentTime >= outT - 0.05 || v.currentTime < inT) v.currentTime = inT; v.play(); }
  else v.pause();
}
v.addEventListener('play', () => { syncAudio(true); setPlayIcon(); });
v.addEventListener('pause', () => { syncAudio(); setPlayIcon(); });
v.addEventListener('seeked', () => syncAudio(true));
function tick() {
  if (dur) {
    if (!v.paused && v.currentTime >= outT) { v.pause(); v.currentTime = outT; }
    const r = rateAt(v.currentTime);
    if (v.playbackRate !== r) { v.playbackRate = r; for (const a of audios) a.el.playbackRate = r; }
    $('slowTag').style.display = r !== 1 ? 'block' : 'none';
    if (!v.paused) syncAudio();
    $('time').textContent = `${fmt(v.currentTime)} / ${fmt(dur)}`;
    $('ph').style.left = (v.currentTime / dur * 100) + '%';
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
$('play').onclick = togglePlay;
$('back5').onclick = () => { v.currentTime = Math.max(0, v.currentTime - 5); };
$('fwd5').onclick = () => { v.currentTime = Math.min(dur, v.currentTime + 5); };

// ---------- timeline ----------
function buildTicks() {
  const n = 6; $('ticks').innerHTML = '';
  // Short videos get tenths of a second so no two marks read the same.
  for (let i = 0; i <= n; i++) { const s = document.createElement('span'); s.textContent = dur < 30 ? (dur * i / n).toFixed(1) + 's' : fmtS(dur * i / n); $('ticks').appendChild(s); }
}
function draw() {
  if (!dur) return;
  const pct = (t) => (t / dur * 100) + '%';
  $('sel').style.left = pct(inT); $('sel').style.width = ((outT - inT) / dur * 100) + '%';
  $('hIn').style.left = pct(inT); $('hOut').style.left = pct(outT);
  $('hIn').setAttribute('aria-valuetext', fmt(inT)); $('hOut').setAttribute('aria-valuetext', fmt(outT));
  if (slow) { $('slowBox').hidden = false; $('slowBox').style.left = pct(slow.from); $('slowBox').style.width = ((slow.to - slow.from) / dur * 100) + '%'; }
  else $('slowBox').hidden = true;
  if (document.activeElement !== $('inTime')) $('inTime').value = fmt(inT);
  if (document.activeElement !== $('outTime')) $('outTime').value = fmt(outT);
  $('trimInfo').innerHTML = `Length <b>${fmtS(outT - inT)}</b>`;
  $('slowOn').textContent = slow ? 'On' : '';
  $('shapeOn').textContent = vert ? '9:16' : '';
  $('slowInfo').textContent = slow ? `Slow-mo ${fmt(slow.from)} → ${fmt(slow.to)} at ${speed === 0.5 ? '½' : '¼'} speed` : 'Pick where slow-mo starts and ends with the playhead.';
  const final = finalLen(inT, outT);
  $('subtitle').textContent = `${fmtS(dur)} long · after edit ${fmtS(final)}${data && data.info.width ? ` · ${data.info.width}×${data.info.height}` : ''}`;
  drawFit();
  if (!exporting) $('exportBtn').disabled = !(dur > 0.21) || tooBig;
}
// How long the export will be (slow-mo makes its part longer).
function finalLen(a0, b0) {
  let n = b0 - a0;
  if (slow) { const a = Math.max(a0, slow.from), b = Math.min(b0, slow.to); if (b > a) n += (b - a) * (1 / speed - 1); }
  return n;
}
// Will it fit the chosen size? Same numbers as the export (limits.js).
const SIZES = [10, 25, 50, 100];
const exportHasSound = () => (audios.length ? audios.some((a) => a.on && a.vol > 0) : clipHasSound() && mainTrack.on && mainTrack.vol > 0);
let tooBig = false, fitTarget = 0;
// An export that still came out too big (encoders can overshoot): remember it, so
// the same length at the same size offers the fixes instead of failing again.
let sizeFail = null; // { mb, len }
function drawFit() {
  const mb = Number($('sizeSel').value) || 0, box = $('fit');
  tooBig = false;
  if (!mb || !dur) { box.hidden = true; return; }
  const snd = exportHasSound(), len = finalLen(inT, outT), max = BustedLimits.maxSecondsFor(mb, snd);
  const failed = sizeFail && sizeFail.mb === mb && len >= sizeFail.len - 0.05;
  box.hidden = false;
  tooBig = !BustedLimits.fits(mb, len, snd) || failed;
  box.classList.toggle('bad', tooBig);
  if (!tooBig) { $('fitMsg').textContent = `Fits: up to ${fmtS(max)} at ${mb} MB.`; $('fitActs').hidden = true; return; }
  fitTarget = failed ? Math.min(max, Math.floor(len * 0.85)) : max;
  const bigger = SIZES.find((x) => x > mb && BustedLimits.fits(x, len, snd));
  $('fitMsg').textContent = failed ? `It came out bigger than ${mb} MB. Trim it a bit or pick a bigger size.`
    : `Too long for ${mb} MB (${fmtS(len)}, max ${fmtS(max)}).`;
  $('fitActs').hidden = false;
  $('fitTrim').textContent = `Trim to ${fmtS(fitTarget)}`;
  $('fitBigger').hidden = !bigger; if (bigger) { $('fitBigger').textContent = `Use ${bigger} MB`; $('fitBigger').dataset.mb = bigger; }
}
// Shorten the end until the export is fitTarget long (slow-mo counts, so search for the end).
$('fitTrim').onclick = () => {
  if (!fitTarget) return;
  let lo = inT + minSel(), hi = outT;
  if (finalLen(inT, lo) > fitTarget) return;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (finalLen(inT, mid) <= fitTarget) lo = mid; else hi = mid; }
  outT = Math.floor(lo * 10) / 10 > inT + minSel() ? Math.floor(lo * 10) / 10 : lo;
  v.currentTime = outT; draw();
};
$('fitBigger').onclick = () => { $('sizeSel').value = $('fitBigger').dataset.mb; draw(); };
$('sizeSel').addEventListener('change', () => draw());

// Shortest part you can keep (shorter for very short videos). Export needs > 0.2 s.
const minSel = () => Math.min(0.3, Math.max(0.21, dur / 2));
function timeFromX(clientX) { const r = $('lane').getBoundingClientRect(); return Math.max(0, Math.min(dur, (clientX - r.left) / r.width * dur)); }
let dragging = null;
$('lane').addEventListener('pointerdown', (e) => {
  if (!dur) return;
  if (e.target === $('hIn')) dragging = 'in'; else if (e.target === $('hOut')) dragging = 'out'; else { dragging = 'seek'; v.currentTime = timeFromX(e.clientX); }
  $('lane').setPointerCapture(e.pointerId);
});
$('lane').addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const t = timeFromX(e.clientX);
  if (dragging === 'in') { inT = Math.max(0, Math.min(t, outT - minSel())); v.currentTime = inT; }
  else if (dragging === 'out') { outT = Math.min(dur, Math.max(t, inT + minSel())); v.currentTime = outT; }
  else v.currentTime = t;
  draw();
});
$('lane').addEventListener('pointerup', () => { dragging = null; });
$('lane').addEventListener('pointercancel', () => { dragging = null; });
$('lane').addEventListener('lostpointercapture', () => { dragging = null; });
for (const [id, which] of [['hIn', 'in'], ['hOut', 'out']]) {
  $(id).addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 1 : 0.1;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); e.stopPropagation();
      const d = e.key === 'ArrowLeft' ? -step : step;
      if (which === 'in') inT = Math.max(0, Math.min(outT - minSel(), inT + d)); else outT = Math.min(dur, Math.max(inT + minSel(), outT + d));
      draw();
    }
  });
}

// Typed start / end: Enter or leaving the box applies it; a wrong time puts the old one back.
for (const [id, which] of [['inTime', 'in'], ['outTime', 'out']]) {
  const box = $(id);
  const apply = () => {
    const t = parseT(box.value);
    if (dur && Number.isFinite(t)) {
      if (which === 'in') { inT = Math.max(0, Math.min(t, outT - minSel())); v.currentTime = inT; }
      else { outT = Math.min(dur, Math.max(t, inT + minSel())); v.currentTime = outT; }
    }
    box.value = fmt(which === 'in' ? inT : outT); draw();
  };
  box.addEventListener('change', apply);
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); box.select(); } });
}

// ---------- 9:16 frame ----------
// Where the picture really is inside the black box (the video keeps its shape).
function shownRect() {
  const box = $('screen').getBoundingClientRect(), vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh || !box.width) return null;
  const k = Math.min(box.width / vw, box.height / vh), w = vw * k, h = vh * k;
  return { x: (box.width - w) / 2, y: (box.height - h) / 2, w, h };
}
function cropBox() {
  const r = shownRect(); if (!r) return null;
  // Same rule as the export: the biggest 9:16 frame that fits (tall videos lose a bit of top and bottom).
  const cw = Math.min(r.w, r.h * 9 / 16), ch = Math.min(r.h, r.w * 16 / 9);
  return { x: r.x + (r.w - cw) * cropX, y: r.y + (r.h - ch) / 2, w: cw, h: ch, free: r.w - cw };
}
// The 9:16 frame as the export makes it: the crop frame ('fill'), or a full-height tall frame ('fit').
function frameBox() {
  if (!vert) return null;
  if (fitMode === 'fill') return cropBox();
  const box = $('screen').getBoundingClientRect(); if (!box.width || !shownRect()) return null;
  const w = Math.min(box.width, box.height * 9 / 16), h = w * 16 / 9;
  return { x: (box.width - w) / 2, y: (box.height - h) / 2, w, h };
}
function layoutCrop() {
  const fitOn = vert && fitMode === 'fit';
  $('fitView').hidden = !fitOn;
  if (fitOn) startFitView();
  const c = $('crop'), b = vert && !fitOn ? cropBox() : null;
  c.hidden = !b;
  // Cover what the 9:16 frame leaves out: panels left, right, above and below it.
  const box = $('screen').getBoundingClientRect();
  const panels = b ? {
    shadeL: [0, 0, b.x, box.height], shadeR: [b.x + b.w, 0, box.width - b.x - b.w, box.height],
    shadeT: [b.x, 0, b.w, b.y], shadeB: [b.x, b.y + b.h, b.w, box.height - b.y - b.h],
  } : {};
  for (const id of ['shadeL', 'shadeR', 'shadeT', 'shadeB']) {
    const el = $(id), p = panels[id];
    el.hidden = !p || p[2] < 1 || p[3] < 1;
    if (!el.hidden) Object.assign(el.style, { left: p[0] + 'px', top: p[1] + 'px', width: p[2] + 'px', height: p[3] + 'px' });
  }
  if (b) {
    Object.assign(c.style, { left: b.x + 'px', top: b.y + 'px', width: b.w + 'px', height: b.h + 'px', bottom: 'auto' });
    c.setAttribute('aria-valuenow', String(Math.round(cropX * 100)));
  }
  drawCaption();
}
function shapeUi() {
  $('fitSeg').hidden = !vert;
  document.querySelectorAll('#fitSeg button').forEach((x) => x.classList.toggle('on', x.dataset.m === fitMode));
  $('shapeHint').textContent = !vert ? 'Turn it on to make the video tall for phones.'
    : fitMode === 'fit' ? 'The whole video fits in the frame, with a blurred copy above and below.'
      : 'Move the frame on the video by dragging it, or with the arrow keys.';
}
$('vert').onchange = () => { vert = $('vert').checked; shapeUi(); layoutCrop(); draw(); if (vert && fitMode === 'fill') $('crop').focus(); };
document.querySelectorAll('#fitSeg button').forEach((x) => x.onclick = () => {
  fitMode = x.dataset.m; shapeUi(); layoutCrop(); draw(); if (fitMode === 'fill') $('crop').focus();
});
// 'Whole video' preview, redrawn every frame while it shows: blurred copy behind, the whole video on top.
// Drawn only when something changed: each new video frame (playing or seeking), resize, mode change.
let fitRaf = 0, fitOn0 = false;
const fitSmall = document.createElement('canvas'); fitSmall.width = 27; fitSmall.height = 48;
function startFitView() {
  if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; drawFitView(); });
  if (!fitOn0) { fitOn0 = true; v.requestVideoFrameCallback(onFitFrame); }
}
function onFitFrame() {
  if ($('fitView').hidden) { fitOn0 = false; return; }
  drawFitView();
  v.requestVideoFrameCallback(onFitFrame);
}
function drawFitView() {
  const cv = $('fitView'); if (cv.hidden) return;
  const box = $('screen').getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const W = Math.round(box.width * dpr), H = Math.round(box.height * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d'), fb = frameBox(), vw = v.videoWidth, vh = v.videoHeight;
  ctx.fillStyle = '#0E0F11'; ctx.fillRect(0, 0, W, H);
  if (fb && vw && vh && v.readyState >= 2) {
    const f = { x: fb.x * dpr, y: fb.y * dpr, w: fb.w * dpr, h: fb.h * dpr };
    // Background: the video covering the frame, shrunk tiny then stretched (= blurred), a bit darker.
    const k = Math.max(27 / vw, 48 / vh), sw = 27 / k, sh = 48 / k;
    fitSmall.getContext('2d').drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, 27, 48);
    ctx.save(); ctx.beginPath(); ctx.rect(f.x, f.y, f.w, f.h); ctx.clip();
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.filter = 'blur(' + Math.max(2, Math.round(f.w * 0.04)) + 'px) brightness(0.88)'; // about as soft as the export
    ctx.drawImage(fitSmall, f.x - 8 * dpr, f.y - 8 * dpr, f.w + 16 * dpr, f.h + 16 * dpr);
    ctx.filter = 'none';
    // The whole video, as wide as the frame (or as tall, for tall videos), in the middle.
    const s = Math.min(f.w / vw, f.h / vh), w = vw * s, h = vh * s;
    ctx.drawImage(v, f.x + (f.w - w) / 2, f.y + (f.h - h) / 2, w, h);
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1.5 * dpr;
    ctx.strokeRect(f.x + 0.75 * dpr, f.y + 0.75 * dpr, f.w - 1.5 * dpr, f.h - 1.5 * dpr);
  }
}
v.addEventListener('loadeddata', () => { if (!$('fitView').hidden) startFitView(); });
let cropDrag = null;
$('crop').addEventListener('pointerdown', (e) => { const b = cropBox(); if (!b) return; cropDrag = { x: e.clientX, from: cropX, free: b.free }; $('crop').setPointerCapture(e.pointerId); });
$('crop').addEventListener('pointermove', (e) => {
  if (!cropDrag || !(cropDrag.free > 0)) return;
  cropX = Math.max(0, Math.min(1, cropDrag.from + (e.clientX - cropDrag.x) / cropDrag.free)); layoutCrop();
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) $('crop').addEventListener(ev, () => { cropDrag = null; });
$('crop').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault(); e.stopPropagation();
  const d = (e.shiftKey ? 0.1 : 0.02) * (e.key === 'ArrowLeft' ? -1 : 1);
  cropX = Math.max(0, Math.min(1, cropX + d)); layoutCrop();
});

// ---------- tools ----------
function setIn() { inT = Math.max(0, Math.min(v.currentTime, outT - minSel())); draw(); }
function setOut() { outT = Math.min(dur, Math.max(v.currentTime, inT + minSel())); draw(); }
$('setIn').onclick = setIn; $('setOut').onclick = setOut;
$('slowFrom').onclick = () => { const t = v.currentTime; slow = { from: t, to: slow && slow.to > t + 0.3 ? slow.to : Math.min(dur, t + 2) }; draw(); };
$('slowTo').onclick = () => { const t = v.currentTime; slow = { from: slow && slow.from < t - 0.3 ? slow.from : Math.max(0, t - 2), to: t }; draw(); };
$('slowClear').onclick = () => { slow = null; draw(); };
const segPick = (segId, attr, fn) => document.querySelectorAll(`#${segId} button`).forEach((b) => b.onclick = () => {
  document.querySelectorAll(`#${segId} button`).forEach((x) => x.classList.toggle('on', x === b)); fn(b.dataset[attr]);
});
segPick('speedSeg', 's', (s) => { speed = Number(s); draw(); });
segPick('posSeg', 'p', (p) => { capPos = p; drawCaption(); });
segPick('sizeSeg', 'z', (z) => { capSize = z; drawCaption(); });
// How much a caption must shrink to fit on one line (90% of the frame width), measured in the
// export's font (Arial Bold). The export gets the same factor, so both show the same.
const capCanvas = document.createElement('canvas').getContext('2d');
function capShrink(text, size, width) {
  if (!text || !(width > 0)) return 1;
  capCanvas.font = `800 ${size}px Arial`;
  const w = capCanvas.measureText(text).width;
  return w > width * 0.9 ? Math.max(0.02, (width * 0.9) / w) : 1; // 0.9: room for the outline
}
let capFit = 1;
function drawCaption() {
  const c = $('capPreview'); c.textContent = $('capText').value.trim().slice(0, 200).replace(/\s+/g, ' ');
  $('textOn').textContent = c.textContent ? 'On' : '';
  const div = { s: 18, m: 12, l: 8 }[capSize];
  // Placed inside the picture (or the 9:16 frame), like the export, not in black bars.
  const b = frameBox(), r = b || shownRect();
  const boxH = $('screen').getBoundingClientRect().height || 300;
  const p = r || { x: 0, y: 0, w: $('screen').getBoundingClientRect().width, h: boxH };
  const size = b ? b.w / (div * 0.75) : p.h / div; // a tall frame sizes text by its width
  capFit = capShrink(c.textContent, size, p.w);
  Object.assign(c.style, { left: p.x + 'px', right: 'auto', width: p.w + 'px', fontSize: (size * capFit) + 'px' });
  c.style.top = capPos === 'top' ? (p.y + p.h * 0.07) + 'px' : '';
  c.style.bottom = capPos === 'bottom' ? (boxH - p.y - p.h + p.h * 0.08) + 'px' : '';
}
$('capText').oninput = drawCaption;
window.addEventListener('resize', layoutCrop);

window.addEventListener('keydown', (e) => {
  // Let sliders, buttons, text boxes and the trim handles use their own keys.
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'SUMMARY' || e.target.isContentEditable || e.target.getAttribute('role') === 'slider') return;
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); v.currentTime = Math.max(0, v.currentTime - 1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); v.currentTime = Math.min(dur, v.currentTime + 1); }
  else if (e.key === 'i' || e.key === 'I') setIn();
  else if (e.key === 'o' || e.key === 'O') setOut();
});

// ---------- export (shown under the button; the page stays usable) ----------
let lastOut = null;
function expState(kind, html) {
  $('exp').hidden = false; $('expMsg').innerHTML = html;
  $('expBarBox').hidden = kind !== 'run'; $('expCancelRow').hidden = kind !== 'run';
  $('expDrag').hidden = kind !== 'ok'; $('expBtns').hidden = kind !== 'ok';
}
async function doExport() {
  if (exporting) return;
  exporting = true; lastOut = null; // only show the file from this export
  v.pause();
  $('exportBtn').disabled = true; $('exportBtn').textContent = 'Saving…';
  const targetMB = Number($('sizeSel').value) || 0;
  $('expBar').style.width = '0%';
  expState('run', targetMB ? `Making it fit in ${targetMB} MB…` : 'Your graphics card is doing the work.');
  const tracks = audios.length ? audios.map((a) => ({ index: a.index, vol: a.vol, on: a.on }))
    : clipHasSound() ? [{ index: 0, vol: mainTrack.vol, on: mainTrack.on }] : []; // no sound in the clip -> export video only
  drawCaption(); // capFit for the frame being exported
  const text = $('capText').value.trim().slice(0, 200).replace(/\s+/g, ' ');
  const sentLen = finalLen(inT, outT); // what this export is for, even if you trim while it runs
  try {
    const r = await busted.editorExport({
      name: $('outName').value, duration: dur, start: inT, end: outT,
      slow: slow ? { from: slow.from, to: slow.to, speed } : null,
      text: text ? { value: text, pos: capPos, size: capSize, fit: capFit } : null, tracks, targetMB,
      crop: vert ? { x: cropX, mode: fitMode } : null,
    });
    lastOut = r.out;
    expState('ok', `<b class="ok">Saved</b> to Edits · ${fmtS(r.duration)} long. Your original video is unchanged.`);
  } catch (e) {
    const msg = escH(String(e.message || e).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''));
    if (/stopped/i.test(msg)) expState('off', '<b class="off">Stopped</b> · Nothing was saved.');
    else {
      // Too big for the size: the fixes (Trim / bigger size) show above the button.
      if (targetMB && /Too long to fit|Could not get it under/i.test(msg)) sizeFail = { mb: targetMB, len: sentLen };
      expState('bad', `<b class="bad">Couldn’t export</b> · ${msg}`);
    }
  }
  exporting = false;
  $('exportBtn').textContent = lastOut ? 'Save again' : 'Done'; draw();
  installTracks();
}
$('exportBtn').onclick = doExport;
$('expCancel').onclick = async () => { $('expMsg').textContent = 'Stopping…'; await busted.editorCancel(); };
$('expDrag').ondragstart = (e) => { e.preventDefault(); if (lastOut) busted.startDrag(lastOut); };
$('expPlay').onclick = () => { if (lastOut) busted.libPlay(lastOut); };
$('expShow').onclick = () => { if (lastOut) busted.showFile(lastOut); };
busted.onExportProgress((p) => { $('expBar').style.width = Math.round(p * 100) + '%'; });
$('folderBtn').onclick = () => { if (data) busted.showFile(data.file); };
$('backBtn').onclick = () => busted.clipBack();

load();
