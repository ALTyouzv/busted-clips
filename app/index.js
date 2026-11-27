// Busted — script for index.html (the Library and Settings window).
// Kept out of the page so the page can forbid inline code.
const $ = (id) => document.getElementById(id);
let st = null, lib = { items: [] }, page = 'library', filter = 'all', starOnly = false, capturing = null;

// ---------- helpers ----------
const fmtDur = (s) => { if (s == null) return ''; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
const fmtSize = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
const fmtGB = (b) => (b / 1024 ** 3).toFixed(b < 10 * 1024 ** 3 ? 1 : 0) + ' GB';
const timeOf = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayLabel(t) {
  const d = new Date(t), now = new Date(); const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(now) - start(d)) / 86400000);
  if (diff === 0) return 'Today'; if (diff === 1) return 'Yesterday';
  if (diff < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
const keyLabel = (k) => String(k || '').replace(/[&<>"']/g, '').replace(/\+/g, ' ');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ICON = {
  play: '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"></path></svg>',
  edit: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"></path></svg>',
  share: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M16 6l-4-4-4 4M12 2v13"></path></svg>',
  more: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="19" cy="12" r="2"></circle></svg>',
  star: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"></path></svg>',
  starO: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"></path></svg>',
};
const TRACK_INFO = { game: ['PC sound', 'var(--game)'], mic: ['You', 'var(--me)'], discord: ['Discord', 'var(--discord)'] };
const KIND = { clip: 'Clip', edit: 'Edit', recording: 'Rec' };

// "Valorant_2026-10-31_21-14-02" -> "Valorant · 9:14 PM"; your own names stay as they are.
function displayName(x) {
  const m = /^(.+?)_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})((?: \([^)]*\))*)$/.exec(x.name);
  if (!m) return x.name;
  const g = x.note && typeof x.note.game === 'string' ? x.note.game : null; // set by hand or when saved
  const base = g !== null ? (g || 'Clip') : m[1] === 'Busted' ? 'Clip' : m[1];
  const t = new Date(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]);
  return `${base} · ${timeOf(t)}${m[8] ? ' ' + m[8].trim() : ''}`;
}
const starred = (x) => !!(x.note && x.note.starred);
// The game a video is from: what Busted noted when saving, else the start of its file name.
function gameOf(x) {
  if (x.note && typeof x.note.game === 'string') return x.note.game; // "" = set to no game
  const m = /^(.+?)_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/.exec(x.name);
  return m && m[1] !== 'Busted' ? m[1] : '';
}
// The last lines of the log, for "Show details" next to a problem.
async function logTail(n) {
  try { return (await busted.getLog()).split('\n').filter((l) => l.trim()).slice(-(n || 12)).join('\n'); } catch { return ''; }
}
// A "Show details" button that opens the latest log lines right under it.
function detailsToggle(host) {
  const b = document.createElement('button'); b.textContent = 'Show details';
  b.onclick = async () => {
    const open = host.querySelector('pre');
    if (open) { open.remove(); b.textContent = 'Show details'; return; }
    const pre = document.createElement('pre'); pre.textContent = 'Loading…'; host.appendChild(pre); b.textContent = 'Hide details';
    pre.textContent = (await logTail(12)) || 'Nothing logged yet.';
  };
  return b;
}

// ---------- navigation ----------
function go(p, section) {
  if (['home', 'clip', 'clips', 'recording', 'recordings', 'edit'].includes(p)) {
    filter = { clip: 'clip', clips: 'clip', recording: 'recording', recordings: 'recording', edit: 'edit' }[p] || 'all';
    p = 'library';
  }
  if (p !== 'settings') p = 'library';
  page = p;
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('on', a.dataset.page === p));
  $('pageLib').hidden = p === 'settings'; $('pageSettings').hidden = p !== 'settings';
  $('searchBox').hidden = p === 'settings';
  $('pageTitle').textContent = p === 'settings' ? 'Settings' : 'Library';
  if (p === 'settings') { loadMics(); loadMonitors(); showSub((section && SUB_OF[section]) || sub); } else { stopHotkeyCapture(); renderLib(); }
  window.scrollTo(0, 0);
  if (section && $(section)) setTimeout(() => $(section).scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
}
// Settings is 4 pages: Capture, Sound, Shortcuts, Storage & app (with Troubleshooting).
const SUB_OF = { secCapture: 'capture', secSound: 'sound', secKeys: 'keys', secStorage: 'app', secApp: 'app', secHelp: 'app' };
let sub = 'capture';
// A shortcut being picked is dropped when you leave the Shortcuts page.
const hkBtn = (which) => $(which === 'rec' ? 'hk-rec' : which === 'clip2' ? 'hk-clip2' : 'hk-clip');
function stopHotkeyCapture() {
  if (!capturing) return;
  hkBtn(capturing).classList.remove('capturing');
  capturing = null; $('hkmsg').textContent = '';
  if (st) render(st);
}
function showSub(sp) {
  if (sp !== 'keys') stopHotkeyCapture();
  sub = sp;
  document.querySelectorAll('.subnav button').forEach((b) => { const on = b.dataset.sp === sp; b.classList.toggle('on', on); b.setAttribute('aria-current', on ? 'page' : 'false'); });
  document.querySelectorAll('#pageSettings .scard').forEach((c) => { c.hidden = c.dataset.sp !== sp; });
}
document.querySelectorAll('.subnav button').forEach((b) => { b.onclick = () => { showSub(b.dataset.sp); window.scrollTo(0, 0); }; });
document.querySelectorAll('nav a').forEach((a) => {
  a.onclick = () => go(a.dataset.page);
  a.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(a.dataset.page); } };
});
busted.onGo((p) => go(p));
// Settings sections scroll to just below the pinned shelf, whatever its height.
const shelfEl = document.querySelector('.shelf');
function shelfHeight() {
  const pinned = getComputedStyle(shelfEl).position === 'sticky';
  document.documentElement.style.setProperty('--shelf-h', (pinned ? shelfEl.offsetHeight : 0) + 'px');
}
new ResizeObserver(shelfHeight).observe(shelfEl);
window.addEventListener('resize', shelfHeight);
$('search').oninput = () => renderLib();
window.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !anyModalOpen()) { e.preventDefault(); if (page === 'settings') go('library'); $('search').focus(); $('search').select(); } });
// Dialogs: the page behind can't be reached with Tab, and focus comes back after.
let modalReturn = null;
const anyModalOpen = () => !!document.querySelector('.modal.open');
// The library may be redrawn while a dialog is open, so remember the card + button.
function focusId(el) {
  const it = el && el.closest ? el.closest('.item') : null;
  return it ? { file: it.dataset.file, a: el.dataset.a || null } : el;
}
function refocus(id) {
  if (!id) return;
  if (id instanceof Element) { if (document.contains(id)) id.focus(); return; }
  const it = [...document.querySelectorAll('.item')].find((i) => i.dataset.file === id.file);
  const t = it && (id.a ? it.querySelector(`[data-a="${id.a}"]`) : it.querySelector('.thumb'));
  if (t) t.focus();
}
function modalOpened(focusEl) {
  if (!document.querySelector('.layout').inert) modalReturn = focusId(document.activeElement);
  document.querySelector('.layout').inert = true;
  if (focusEl) focusEl.focus();
}
function modalClosed() {
  if (anyModalOpen()) return;
  document.querySelector('.layout').inert = false;
  refocus(modalReturn);
  modalReturn = null;
}

// ---------- header + the one health line ----------
const SRC = [['game', 'PC sound'], ['mic', 'Mic'], ['discord', 'Discord']];
const srcEls = {};
for (const [k, label] of SRC) {
  const el = document.createElement('span'); el.className = 'lvl'; el.title = label;
  el.innerHTML = `<span class="lv"><i style="background:${TRACK_INFO[k][1]}"></i></span><span class="vh">${label}</span>`;
  srcEls[k] = el; $('sources').appendChild(el);
}
// Which sound sources are on but not coming in.
function soundProblems(s) {
  const on = s.status.state === 'on';
  if (!on) return null;
  if (!s.hasAudio) return 'No sound in clips right now';
  const bad = SRC.filter(([k]) => s.config.mix[k].on && s.sources && s.sources[k] === 'unavailable').map(([, n]) => n);
  return bad.length ? bad.join(' and ') + ' not working' : null;
}
function renderTop(s) {
  $('ver').textContent = 'v' + s.version;
  const state = s.status.state, kind = s.status.kind, on = state === 'on';
  $('dot').className = 'dot ' + (state === 'off' ? (kind === 'paused' ? 'off' : 'bad') : state);
  const need = s.config.minutes * 60, b = s.buffered;
  let txt;
  if (s.saving) txt = '<span class="spin" aria-hidden="true"></span> <b>Saving your clip…</b>';
  else if (on) txt = b < need - 2 ? `Getting ready · <b>${fmtDur(b)}</b> of ${fmtDur(need)} saved so far` : `Ready · a clip saves the last <b>${fmtDur(need)}</b>`;
  else if (state === 'starting') txt = esc(s.status.text);
  else if (state === 'warn') txt = kind === 'setup' ? 'Not recording' : '<span class="spin" aria-hidden="true"></span> Reconnecting…';
  else txt = kind === 'paused' ? 'Replay paused' : 'Replay is off';
  if (s.recording) txt += s.recInterrupted ? ' · <b style="color:var(--warn)">recording interrupted</b>' : ` · <b style="color:var(--red)">REC ${fmtDur(s.recSeconds)}</b>`;
  $('statusText').innerHTML = txt;
  // Little live meters only while sound is really being recorded.
  const showLv = on && s.hasAudio;
  $('sources').hidden = !showLv;
  for (const [k] of SRC) {
    const st2 = s.sources ? s.sources[k] : null, el = srcEls[k];
    el.className = 'lvl' + (!s.config.mix[k].on || st2 === 'waiting' ? ' off' : st2 === 'unavailable' ? ' bad' : '');
    el.title = TRACK_INFO[k][0] + (!s.config.mix[k].on ? ': left out' : st2 === 'waiting' ? (k === 'discord' ? ': Discord is not open' : ': waiting') : st2 === 'unavailable' ? ': not working' : '');
  }
  const prob = soundProblems(s);
  $('soundProblem').hidden = !prob;
  $('probTxt').textContent = prob || '';
  const savingMain = s.savingMain !== undefined ? s.savingMain : s.saving;
  $('saveBtn').disabled = !on || savingMain;
  $('saveLabel').textContent = savingMain ? 'Saving…' : `Save last ${s.config.minutes} min`;
  $('saveKey').textContent = keyLabel(s.config.hotkey);
  $('recBtn').classList.toggle('live', s.recording);
  $('recLabel').textContent = s.recording ? `Stop · ${fmtDur(s.recSeconds)}` : 'Record';
  $('recKey').textContent = keyLabel(s.config.recHotkey);
  $('pauseBtn').textContent = state !== 'off' ? 'Pause replay' : 'Start replay';
  const needsLook = (s.hotkeysOk && (!s.hotkeysOk.hotkey || !s.hotkeysOk.recHotkey)) || !!prob || !!s.otherCopy;
  $('setDot').textContent = needsLook ? '!' : ''; $('setDot').className = 'count' + (needsLook ? ' warn' : '');
  // ...and on the settings page that needs it
  const look = { spSound: !!prob, spKeys: !!(s.hotkeysOk && (!s.hotkeysOk.hotkey || !s.hotkeysOk.recHotkey)), spApp: !!s.otherCopy };
  for (const id in look) $(id).textContent = look[id] ? '!' : '';
  renderBanner(s);
  renderFoot(s);
  if (!s.config.setupDone && !setupAutoShown) { setupAutoShown = true; openSetup(1); }
  if (setupOpen) setupLive(s);
  // The tour comes once, right after the first-run check (or on the first start after an update).
  if (s.config.setupDone && !s.config.tourDone && !tourAutoShown && !anyModalOpen()) { tourAutoShown = true; openTour(); }
}
(() => { // built once, so keyboard focus survives the once-a-second updates
  const sp = $('soundProblem'); sp.hidden = true;
  sp.innerHTML = '<span class="problem" id="probTxt"></span> ';
  const f = document.createElement('button'); f.className = 'linkbtn'; f.textContent = 'Fix'; f.onclick = () => go('settings', 'secSound'); sp.appendChild(f);
})();
// One banner, only for things that need you: the most important one wins.
let bannerKey = null;
function bannerFor(s) {
  const k = s.status.kind, state = s.status.state;
  if (state === 'warn' && k === 'setup') return { key: 'setup', bad: true, title: 'The recorder couldn’t start', body: s.status.text + ' Nothing is being recorded until this is fixed.', acts: [['Try again', restartReplay], ['details'], ['Run the check', () => openSetup(1)]] };
  if (state === 'warn' && k === 'screen') return { key: 'screen', title: 'Capture interrupted', body: 'New footage isn’t being saved right now. Busted keeps trying to reconnect on its own. This usually happens on the lock screen, a UAC prompt, or when a game switches display mode.', acts: [['details']] };
  if (state === 'off' && k === 'disk') return { key: 'disk', bad: true, title: 'Your disk is almost full', body: 'Replay stopped so your PC doesn’t run out of space. Delete some videos, then start replay again.', acts: [['Open videos folder', () => busted.openFolder()], ['Start replay', restartReplay]] };
  if (state === 'off' && k === 'start') return { key: 'start:' + s.status.text, bad: true, title: 'Replay couldn’t start', body: s.status.text, acts: [['Try again', restartReplay], ['details']] };
  if (s.hotkeysOk && (!s.hotkeysOk.hotkey || !s.hotkeysOk.recHotkey)) return { key: 'hotkey', title: 'A shortcut isn’t working', body: `Another app is using ${!s.hotkeysOk.hotkey ? keyLabel(s.config.hotkey) : keyLabel(s.config.recHotkey)}. Pick a different one.`, acts: [['Change shortcut', () => go('settings', 'secKeys')]] };
  return null;
}
function renderBanner(s) {
  const b = bannerFor(s), box = $('banner');
  const key = b ? JSON.stringify([b.bad, b.title, b.body, b.acts.map((a) => a[0])]) : null;
  if (key === bannerKey) return; // keep it as it is (and any open details)
  bannerKey = key; box.innerHTML = ''; box.hidden = !b;
  if (!b) return;
  box.className = 'banner' + (b.bad ? ' bad' : ''); box.setAttribute('role', b.bad ? 'alert' : 'status');
  box.innerHTML = `<span class="bi" aria-hidden="true">!</span><div class="bt"><b>${esc(b.title)}</b><span>${esc(b.body)}</span></div><div class="ba"></div>`;
  const acts = box.querySelector('.ba');
  for (const [label, fn] of b.acts) {
    if (label === 'details') { acts.appendChild(detailsToggle(box)); continue; }
    const btn = document.createElement('button'); btn.textContent = label; btn.onclick = fn; acts.appendChild(btn);
  }
}
async function restartReplay() {
  const wasRunning = !!st && st.status.state !== 'off';
  let s = await busted.toggle();          // stops it if it was running, starts it if it was off
  if (wasRunning) s = await busted.toggle(); // it was running but stuck: start it again
  render(s);
}
function renderFoot(s) {
  const items = lib.items || [];
  $('footUsed').textContent = `${items.length} video${items.length === 1 ? '' : 's'} · ${fmtSize(lib.total || 0)}`;
  const foot = $('foot'), bar = $('diskBar');
  if (s.disk && s.disk.free != null) {
    const used = lib.total || 0, pct = Math.min(100, used / Math.max(1, used + s.disk.free) * 100);
    bar.firstChild.style.width = Math.max(2, pct) + '%';
    foot.className = 'foot' + (s.disk.full ? ' full' : s.disk.low ? ' low' : '');
    $('footFree').textContent = `${fmtGB(s.disk.free)} free${s.disk.low || s.disk.full ? ' · running low' : ''}`;
  }
}
$('saveBtn').onclick = () => busted.saveNow();
$('recBtn').onclick = async () => render(await busted.recToggle());
$('pauseBtn').onclick = async () => render(await busted.toggle());
$('foot').onclick = () => busted.openFolder();
$('openFolderBtn').onclick = () => busted.openFolder();

busted.onLevels((l) => {
  for (const [k] of SRC) {
    const db = l[k] ?? -90, v = Math.max(0, Math.min(1, (db + 60) / 60));
    srcEls[k].querySelector('.lv i').style.width = (v * 100) + '%';
    if (rows[k]) rows[k].bar.style.width = (v * 100) + '%';
    if (suRows[k]) suRows[k].style.width = (v * 100) + '%';
  }
});

// ---------- first-launch tour: the main buttons, one at a time (Skip ends it) ----------
let tourOpen = false, tourStep = 0, tourAutoShown = false;
function tourSteps() {
  const c = (st && st.config) || {};
  const k = (x) => `<kbd>${keyLabel(x)}</kbd>`;
  const steps = [
    { el: null, title: 'Welcome to Busted', text: 'Busted quietly keeps the last few minutes of your screen and sound while you play. Nothing is saved until you ask. Here is a quick look at the main buttons.' },
    { el: 'saveBtn', title: 'Save a clip', text: `Something cool just happened? Press ${k(c.hotkey)} in your game, or this button. Busted saves the last ${Number(c.minutes) || 5} minutes as a clip.` },
  ];
  if (c.screen2) steps.push({ el: 'saveBtn', title: 'Your second screen', text: `Busted records your other screen too. Press ${k(c.hotkey2)} to save a clip of it.` });
  steps.push(
    { el: 'recBtn', title: 'Record', text: `For long videos: press ${k(c.recHotkey)} (or this button) to start recording, and again to stop.` },
    { el: 'health', title: 'Is it working?', text: 'This line shows if Busted is keeping your replay and which sounds are coming in (PC sound, your mic, Discord). You can pause it here.' },
    { el: 'groups', title: 'Your clips', text: 'Your clips and recordings show up here. Click one to cut it, add slow-mo or text, or make it tall for TikTok and Shorts.' },
    { el: 'navSettings', title: 'Settings', text: 'Change the shortcuts, the screen, the sound and how long clips are. You can see this tour again from Settings.' },
  );
  return steps;
}
function openTour() {
  if (tourOpen) return;
  tourOpen = true; tourStep = 0;
  $('tourDlg').classList.add('open');
  modalOpened(null);
  showTourStep();
}
function showTourStep() {
  const steps = tourSteps(), s = steps[tourStep], last = tourStep === steps.length - 1;
  $('tourTitle').textContent = s.title; $('tourText').innerHTML = s.text;
  $('tourNum').textContent = `${tourStep + 1} of ${steps.length}`;
  $('tourBack').hidden = tourStep === 0;
  $('tourNext').textContent = tourStep === 0 ? 'Show me' : last ? 'Got it' : 'Next';
  $('tourSkip').hidden = last;
  placeTour();
  $('tourTitle').focus();
}
// Put the hole around the button and the card under it (or above it, or in the middle).
function placeTour() {
  if (!tourOpen) return;
  const s = tourSteps()[tourStep] || {}, hole = $('tourHole'), card = $('tourCard');
  const el = s.el ? $(s.el) : null;
  let r = el && el.offsetParent !== null ? el.getBoundingClientRect() : null;
  if (r && (r.width < 1 || r.height < 1)) r = null;
  if (r && s.el === 'groups') r = { left: r.left, top: r.top, width: r.width, height: Math.min(r.height, 260), bottom: r.top + Math.min(r.height, 260), right: r.right };
  const W = window.innerWidth, H = window.innerHeight, cw = card.offsetWidth, ch = card.offsetHeight, pad = 6;
  if (!r) {
    hole.className = 'hole none'; hole.removeAttribute('style');
    Object.assign(card.style, { left: Math.max(16, (W - cw) / 2) + 'px', top: Math.max(16, (H - ch) / 2) + 'px' });
    return;
  }
  hole.className = 'hole';
  Object.assign(hole.style, { left: (r.left - pad) + 'px', top: (r.top - pad) + 'px', width: (r.width + pad * 2) + 'px', height: (r.height + pad * 2) + 'px' });
  let top = r.bottom + pad + 12;
  if (top + ch > H - 16) top = r.top - pad - 12 - ch; // no room below: above
  if (top < 16) top = Math.max(16, (H - ch) / 2); // no room above either: middle
  const left = Math.min(Math.max(16, r.left + r.width / 2 - cw / 2), W - cw - 16);
  Object.assign(card.style, { left: left + 'px', top: top + 'px' });
}
async function endTour() {
  if (!tourOpen) return;
  tourOpen = false; $('tourDlg').classList.remove('open');
  modalClosed();
  // The button that opened it may be on a page that's hidden now: land on the menu instead.
  const a = document.activeElement;
  if (!a || a === document.body || a.offsetParent === null) { const n = document.querySelector('nav a.on'); if (n) n.focus(); }
  render(await busted.setOption('tourDone', true));
}
$('tourNext').onclick = () => { if (tourStep >= tourSteps().length - 1) endTour(); else { tourStep++; showTourStep(); } };
$('tourBack').onclick = () => { if (tourStep > 0) { tourStep--; showTourStep(); } };
$('tourSkip').onclick = endTour;
window.addEventListener('resize', placeTour);

// ---------- first-run check: screen, sound, a test clip ----------
let setupOpen = false, setupStep = 1, setupAutoShown = false, setupTested = null; // null = not tried, true/false = result
let setupSession = 0, testing = false;
const suRows = {};
const STEPS = ['Screen', 'Sound', 'Test clip'];
function openSetup(step) {
  setupSession++; testing = false;
  setupOpen = true; setupStep = step || 1; setupTested = null;
  $('setupDlg').classList.add('open');
  renderSetup();
  modalOpened($('setupTitle'));
}
function closeSetup() {
  if (!setupOpen) return;
  setupSession++; testing = false; setupLock(false);
  setupOpen = false; $('setupDlg').classList.remove('open');
  const v = $('suVideo'); if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
  modalClosed();
}
function setupLock(on) { for (const id of ['setupBack', 'setupNext', 'setupLater']) $(id).disabled = on; }
// Leaving the check early (Set up later, or Esc): it can be run again from Settings.
async function setupLater() {
  if (testing) return;
  closeSetup();
  await busted.setOption('setupSkipped', true);
  render(await busted.setOption('setupDone', true));
}
// A start button for when replay isn't running.
function startBtn() { const b = document.createElement('button'); b.textContent = 'Start replay'; b.onclick = async () => { b.disabled = true; render(await busted.toggle()); }; return b; }
function renderSetup() {
  $('steps').innerHTML = STEPS.map((n, i) => `${i ? '<span class="sep"></span>' : ''}<span class="${i + 1 === setupStep ? 'on' : i + 1 < setupStep ? 'done' : ''}"><i>${i + 1 < setupStep ? '✓' : i + 1}</i>${n}</span>`).join('');
  const body = $('setupBody');
  for (const k of Object.keys(suRows)) delete suRows[k];
  suKey = null;
  if (setupStep === 1) {
    body.innerHTML = `<h3 id="setupTitle" tabindex="-1">Choose your screen</h3><p class="lead">Busted records one screen. Pick the one you play games on.</p>
      <div class="screenrow"><div class="shot" id="suShot">Taking a picture…</div>
        <div class="field" style="flex:1;min-width:200px"><span>Record this screen</span><select id="suMonitor"></select>
        <div class="fieldnote" id="suCapture" style="margin-top:6px"></div></div></div>`;
    fillMonitors($('suMonitor'));
    $('suMonitor').onchange = async (e) => { $('suShot').textContent = 'Switching screen…'; render(await busted.setCapture({ monitor: Number(e.target.value) })); suPreview(); };
    suPreview();
  } else if (setupStep === 2) {
    body.innerHTML = `<h3 id="setupTitle" tabindex="-1">Check your sound</h3><p class="lead">Play something with sound and say a few words. Each bar should move.</p>
      <label class="field"><span>Microphone</span><select id="suMic"></select></label>
      <div id="suTracks"></div><div class="fieldnote bad" id="suSoundNote" hidden></div>`;
    fillMics($('suMic'));
    $('suMic').onchange = async (e) => render(await busted.setMic(e.target.value));
    for (const [k, label, note] of TRACKS) {
      const r = document.createElement('div'); r.className = 'track';
      r.innerHTML = `<span class="tname"><span class="chip ${k}" style="padding:0;background:none"><i></i></span><span>${label}<span class="note">${note}</span></span></span><div class="meter"><i style="background:${TRACK_INFO[k][1]}"></i></div><span class="note" data-k="${k}"></span>`;
      suRows[k] = r.querySelector('.meter i');
      $('suTracks').appendChild(r);
    }
  } else {
    body.innerHTML = `<h3 id="setupTitle" tabindex="-1">Save a test clip</h3><p class="lead">Busted saves the last 10 seconds and plays it here, so you can check the picture and the sound.</p>
      <div class="row"><button class="primary" id="suTest">Save a test clip</button><span class="fieldnote" id="suTestMsg"></span></div>
      <div id="suResult"></div>`;
    $('suTest').onclick = suRunTest;
  }
  $('setupBack').hidden = setupStep === 1;
  setupButtons();
  if (st) setupLive(st);
}
function goStep(n) {
  if (n < 3) setupTested = null; // anything may change on earlier steps: test again
  setupStep = n; renderSetup(); $('setupTitle').focus();
}
function setupButtons() {
  const n = $('setupNext');
  if (setupStep < 3) { n.textContent = 'Next'; n.className = 'primary'; return; }
  n.textContent = setupTested ? 'It works, finish' : 'Finish without a test';
  n.className = setupTested ? 'primary' : '';
}
// Parts of the open step that follow the live state.
let suKey = null;
function setupLive(s) {
  const state = s.status.state;
  if (setupStep === 1 && $('suCapture')) {
    const key = [state, s.status.kind, s.status.text, s.encoder, s.basicCapture].join('|');
    if (key !== suKey) {
      suKey = key;
      const el = $('suCapture');
      el.className = 'fieldnote' + (state === 'on' || state === 'starting' ? '' : ' bad');
      el.innerHTML = state === 'on' ? `<span class="dot on"></span><span>Busted can see this screen${s.encoder ? ' · ' + esc(s.encoder) : ''}</span>`
        : state === 'starting' ? `<span class="dot starting"></span><span>${esc(s.status.text)}</span>`
        : state === 'warn' ? `<span>${s.status.kind === 'setup' ? 'The recorder couldn’t start.' : 'Busted can’t see the screen right now. It keeps trying.'}</span>`
        : `<span>${esc(s.status.kind === 'paused' ? 'Replay is paused, so Busted isn’t looking at the screen.' : s.status.text)}</span>`;
      if (state === 'off') el.appendChild(startBtn());
      if (state === 'warn' || (state === 'off' && s.status.kind !== 'paused')) el.appendChild(detailsToggle(el));
      if (state === 'on' && s.basicCapture) el.insertAdjacentHTML('beforeend', '<span class="hint" style="flex-basis:100%">Using basic capture (slower): your graphics card’s capture didn’t work on this screen.</span>');
    }
  }
  if (setupStep === 3 && $('suTest')) {
    const ready = state === 'on' && s.buffered >= 3;
    $('suTest').disabled = testing || !ready;
    const key = testing ? 'testing' : ready ? 'ready' : [state, s.status.kind].join('|');
    if (key !== suKey) {
      suKey = key;
      const m = $('suTestMsg'); m.innerHTML = ''; m.className = 'fieldnote';
      if (testing) m.innerHTML = '<span class="spin" aria-hidden="true"></span><span>Saving…</span>';
      else if (ready) m.innerHTML = '';
      else if (state === 'on' || state === 'starting') m.innerHTML = '<span class="spin" aria-hidden="true"></span><span>Getting ready, one moment…</span>';
      else if (state === 'warn') { m.className = 'fieldnote bad'; m.innerHTML = '<span>Capture is interrupted, so a test can’t be saved right now.</span>'; }
      else { m.className = 'fieldnote bad'; m.innerHTML = '<span>Replay isn’t running.</span>'; m.appendChild(startBtn()); }
    }
  }
  if (setupStep === 2 && $('suTracks')) {
    for (const [k] of TRACKS) {
      const n = $('suTracks').querySelector(`[data-k="${k}"]`); if (!n) continue;
      const [txt, cls] = trackState(s, k); n.textContent = txt; n.className = 'note ' + cls;
    }
    const note = $('suSoundNote');
    const prob = s.status.state === 'on' && !s.hasAudio;
    note.hidden = !prob;
    if (prob && !note.dataset.on) { note.dataset.on = '1'; note.innerHTML = '<span>Busted is recording without sound right now.</span>'; note.appendChild(detailsToggle(note)); }
    if (!prob) delete note.dataset.on;
  }
}
async function suPreview() {
  const el = $('suShot'); if (!el) return;
  el.className = 'shot'; el.textContent = 'Taking a picture…';
  const r = await busted.previewMonitor(Number($('suMonitor').value || (st ? st.config.monitor : 0)));
  if (!$('suShot')) return;
  if (r.ok) { el.className = 'shot has'; el.innerHTML = ''; const img = document.createElement('img'); img.src = r.url; img.alt = 'What Busted sees on this screen'; el.appendChild(img); }
  else el.textContent = 'Couldn’t see this screen: ' + r.msg;
}
async function suRunTest() {
  const sess = setupSession;
  const old = $('suVideo'); if (old) { old.pause(); old.removeAttribute('src'); old.load(); }
  $('suResult').innerHTML = '';
  testing = true; setupTested = null; setupLock(true); setupButtons(); suKey = null; if (st) setupLive(st);
  let file = false;
  try { file = await busted.saveTest(); } catch { file = false; }
  if (sess !== setupSession) return; // the check was closed or restarted meanwhile
  await loadLib();
  const failLine = file ? '' : (await logTail(6)).split('\n').reverse().find((l) => /failed|error|could not|not enough/i.test(l)) || '';
  if (sess !== setupSession) return;
  testing = false; setupLock(false); suKey = null;
  if (sess !== setupSession || !setupOpen || setupStep !== 3 || !$('suResult')) return;
  const b = $('suTest'), res = $('suResult');
  b.textContent = 'Save another test clip'; b.className = '';
  if (st) setupLive(st);
  const x = file && lib.items.find((i) => i.file === file);
  if (x) {
    setupTested = true;
    res.innerHTML = `<video id="suVideo" controls></video><div class="result ok" style="margin-top:10px"><span><b>Saved.</b> Did you see your screen and hear the sound? If yes, you’re done.</span><button class="linkbtn" id="suWrong">Something’s wrong</button></div>`;
    $('suVideo').src = x.url; $('suVideo').play().catch(() => {});
    $('suWrong').onclick = () => {
      setupTested = false; setupButtons();
      const r = res.querySelector('.result'); r.className = 'result';
      r.innerHTML = '<span><b>No picture?</b> Go back to step 1 and pick another screen. <b>No sound?</b> Go back to step 2 and make sure the bars move.</span>';
      r.appendChild(detailsToggle(r));
    };
  } else {
    setupTested = false;
    res.innerHTML = `<div class="result bad"><span><b>The test clip didn’t save.</b> ${esc(failLine.replace(/^\[[^\]]*\]\s*/, '') || 'Replay may not be running yet: wait a few seconds and try again.')}</span></div>`;
    res.firstChild.appendChild(detailsToggle(res.firstChild));
  }
  setupButtons();
}
$('setupBack').onclick = () => { if (setupStep > 1 && !testing) goStep(setupStep - 1); };
$('setupNext').onclick = async () => {
  if (testing) return;
  if (setupStep < 3) { goStep(setupStep + 1); return; }
  const verified = setupTested === true;
  closeSetup(); go('library');
  await busted.setOption('setupSkipped', !verified);
  render(await busted.setOption('setupDone', true));
};
$('setupLater').onclick = setupLater;
$('rerunSetup').onclick = () => openSetup(1);
$('rerunTour').onclick = () => { go('library'); openTour(); };

// ---------- library ----------
// Briefly mark what was just saved (instead of a big "latest" card).
const freshUntil = new Map(), seenSaves = new Set();
function noteSaves(s) {
  for (const r of s.recentSaves || []) {
    const id = r.file + '|' + r.t;
    if (seenSaves.has(id)) continue;
    seenSaves.add(id);
    if (Date.now() - r.t < 60000) {
      freshUntil.set(r.file, Date.now() + 8000);
      const el = [...document.querySelectorAll('.item')].find((i) => i.dataset.file === r.file);
      if (el) el.classList.add('fresh');
    }
  }
}
async function loadLib() {
  lib = await busted.libList();
  renderLib(); if (st) renderFoot(st);
}
const FILTERS = [['all', 'All'], ['clip', 'Clips'], ['recording', 'Recordings'], ['edit', 'Edits']];
$('filters').innerHTML = FILTERS.map(([f, label]) => `<button role="tab" data-f="${f}">${label} <span class="n"></span></button>`).join('');
$('filters').querySelectorAll('button').forEach((b) => b.onclick = () => { filter = b.dataset.f; renderLib(); });
$('filters').onkeydown = (e) => { // arrow keys move between tabs
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const i = FILTERS.findIndex(([f]) => f === filter), n = FILTERS[(i + (e.key === 'ArrowRight' ? 1 : FILTERS.length - 1)) % FILTERS.length][0];
  filter = n; renderLib(); $('filters').querySelector(`[data-f="${n}"]`).focus();
};
function renderFilters(items) {
  const n = (f) => items.filter((x) => (f === 'all' || x.kind === f) && (!starOnly || starred(x)) && gameOk(x)).length;
  $('filters').querySelectorAll('button').forEach((b) => {
    const on = b.dataset.f === filter;
    b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
    b.querySelector('.n').textContent = n(b.dataset.f);
  });
  $('starOnly').classList.toggle('on', starOnly); $('starOnly').setAttribute('aria-pressed', String(starOnly));
  $('editsFolder').hidden = filter !== 'edit'; // where your exported edits are
}
$('starOnly').onclick = () => { starOnly = !starOnly; renderLib(); };
$('editsFolder').onclick = () => busted.openFolder('edits');

// Game menu ("" = all games, "-" = videos with no game)
let game = '', gamesKey = '';
const gameOk = (x) => !game || (game === '-' ? !gameOf(x) : gameOf(x) === game);
function renderGames(items) {
  const count = new Map();
  for (const x of items) { const g = gameOf(x) || '-'; count.set(g, (count.get(g) || 0) + 1); }
  if (game && !count.has(game)) game = '';
  const named = [...count.keys()].filter((g) => g !== '-').sort((a, b) => count.get(b) - count.get(a) || a.localeCompare(b));
  const opts = [['', `All games`], ...named.map((g) => [g, `${g} (${count.get(g)})`]), ...(count.has('-') && named.length ? [['-', `Other (${count.get('-')})`]] : [])];
  const key = JSON.stringify(opts);
  const sel = $('gameSel');
  sel.hidden = !named.length;
  if (key !== gamesKey) { // rebuild only when the list really changed (keeps the menu usable)
    gamesKey = key;
    sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('');
  }
  sel.value = game;
}
$('gameSel').onchange = () => { game = $('gameSel').value; renderLib(); };

// Grid or list (remembered on this PC)
let view = 'grid';
try { if (localStorage.getItem('busted.view') === 'list') view = 'list'; } catch {}
function renderView() { $('viewSeg').querySelectorAll('button').forEach((b) => { const on = b.dataset.v === view; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }); }
$('viewSeg').querySelectorAll('button').forEach((b) => b.onclick = () => {
  view = b.dataset.v; try { localStorage.setItem('busted.view', view); } catch {}
  renderLib();
});

// Picking several videos at once
const picked = new Set();
function updateSel() {
  const n = picked.size;
  $('selbar').hidden = !n; $('libbar').hidden = !!n;
  $('groups').classList.toggle('picking', !!n);
  document.querySelectorAll('#groups .item').forEach((el) => {
    const on = picked.has(el.dataset.file);
    el.classList.toggle('picked', on);
    const c = el.querySelector('.pick'); if (c && c.checked !== on) c.checked = on;
  });
  if (!n) return;
  $('selN').textContent = `${n} selected`;
  const items = (lib.items || []).filter((x) => picked.has(x.file));
  $('selStar').textContent = items.some((x) => !starred(x)) ? 'Star' : 'Unstar';
  delete $('selDel').dataset.sure; $('selDel').textContent = 'Move to Recycle Bin';
}
function clearPicks() {
  const inBar = $('selbar').contains(document.activeElement);
  picked.clear(); updateSel();
  // the bar is gone: keep keyboard focus in the library
  if (inBar) ($('filters').querySelector('button.on') || $('search')).focus();
}
$('selCancel').onclick = clearPicks;
$('selFolder').onclick = () => { const f = [...picked][0]; if (f) busted.showFile(f); };
$('selStar').onclick = async () => {
  const items = (lib.items || []).filter((x) => picked.has(x.file));
  const on = items.some((x) => !starred(x));
  for (const x of items) await busted.setStar(x.file, on);
  loadLib();
};
$('selDel').onclick = async () => {
  const b = $('selDel');
  if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = `Click again to move ${picked.size} to the Recycle Bin`; return; }
  const files = [...picked]; let failed = 0;
  for (const f of files) if (!(await busted.libDelete(f))) failed++;
  clearPicks(); loadLib();
  if (failed) alert(`${failed} video${failed === 1 ? '' : 's'} could not be moved. ${failed === 1 ? 'It' : 'They'} may be open in another app.`);
};
let renaming = false, libPending = false;
function renderLib() {
  const items = lib.items || [];
  $('nAll').textContent = items.length || '';
  if (page === 'settings') return;
  if (renaming || openMenu) { libPending = true; return; } // don't pull the list out from under you
  libPending = false;
  renderGames(items);
  renderFilters(items);
  renderView();
  for (const f of [...picked]) if (!items.some((x) => x.file === f)) picked.delete(f);
  // Remember what had keyboard focus so it can get it back after the redraw.
  const fe = document.activeElement, fi = fe && fe.closest ? fe.closest('.item') : null;
  const keep = fi ? { file: fi.dataset.file, a: fe.dataset.a || null, pick: fe.classList.contains('pick') } : null;
  const q = $('search').value.trim().toLowerCase();
  let shown = items.filter((x) => (filter === 'all' || x.kind === filter) && (!starOnly || starred(x)) && gameOk(x)
    && (!q || x.name.toLowerCase().includes(q) || displayName(x).toLowerCase().includes(q) || (x.note && x.note.game || '').toLowerCase().includes(q)));
  const groups = $('groups');
  groups.innerHTML = '';
  if (!shown.length) {
    const e = document.createElement('div'); e.className = 'empty';
    const hk = st ? keyLabel(st.config.hotkey) : 'Alt F8', rk = st ? keyLabel(st.config.recHotkey) : 'Alt F7';
    const voice = st && st.config.voice.on && st.voice && st.voice.state === 'on' ? `<span>Or say “${esc(st.config.voice.phrase)}”</span>` : '';
    e.innerHTML = q ? '<b>Nothing found</b><span>Try a different search.</span>'
      : game && items.length ? '<b>Nothing here</b><span>No videos match this game and filter.</span>'
      : starOnly ? '<b>No starred videos</b><span>Star the clips you want to keep: auto-cleanup never deletes them.</span>'
      : !items.length ? `<b>No videos yet</b><span>While you play, press <kbd>${hk}</kbd> and Busted saves the last few minutes.</span><div class="keys"><span><kbd>${hk}</kbd> save a clip</span><span><kbd>${rk}</kbd> start / stop recording</span>${voice}</div>`
      : filter === 'recording' ? `<b>No recordings yet</b><span>Press <kbd>${rk}</kbd> to start recording and again to stop.</span>`
      : filter === 'edit' ? '<b>No edits yet</b><span>Click any video to trim it, add slow-mo or text, or make it vertical.</span>'
      : `<b>No clips yet</b><span>Press <kbd>${hk}</kbd> while you play.</span>`;
    groups.appendChild(e); updateSel(); return;
  }
  shown = shown.slice(0, 300);
  const byDay = new Map();
  for (const x of shown) { const d = dayLabel(x.mtime); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(x); }
  for (const [d, list] of byDay) {
    const sec = document.createElement('section'); sec.className = 'section';
    sec.innerHTML = `<h2>${esc(d)} <span class="muted">${list.length}</span></h2>`;
    const grid = document.createElement('div'); grid.className = view === 'list' ? 'rows' : 'grid';
    list.forEach((x) => grid.appendChild(view === 'list' ? itemRow(x) : itemCard(x)));
    sec.appendChild(grid); groups.appendChild(sec);
  }
  if (keep) {
    const el = [...groups.querySelectorAll('.item')].find((i) => i.dataset.file === keep.file);
    const t = el && (keep.pick ? el.querySelector('.pick') : keep.a ? el.querySelector(`[data-a="${keep.a}"]`) : el.querySelector('.thumb'));
    if (t) t.focus();
  }
  updateSel();
}
setInterval(() => { // un-mark "just saved" after a few seconds
  const now = Date.now(); let changed = false;
  for (const [f, t] of freshUntil) if (t < now) { freshUntil.delete(f); changed = true; }
  if (changed) document.querySelectorAll('.item.fresh').forEach((el) => { if (!freshUntil.has(el.dataset.file)) el.classList.remove('fresh'); });
}, 1000);
function thumbHtml(x) {
  const tag = x.kind === 'clip' ? '' : `<span class="tag ${x.kind}"><i></i>${KIND[x.kind].toUpperCase()}</span>`;
  return `<button class="thumb" draggable="true" aria-label="Play ${esc(displayName(x))}" title="Click to play · drag into Discord to send">${x.thumbUrl ? `<img src="${esc(x.thumbUrl)}" alt="" loading="lazy">` : ''}${tag}<span class="play">${ICON.play}</span>${starred(x) ? `<span class="star" aria-label="Starred">${ICON.star}</span>` : ''}${x.duration ? `<span class="len">${fmtDur(x.duration)}</span>` : ''}</button>`;
}
function wireThumb(el, x) {
  const t = el.querySelector('.thumb');
  t.onclick = () => busted.openEditor(x.file);
  // Drag the video out of Busted, straight into a Discord chat.
  t.ondragstart = (e) => { e.preventDefault(); busted.startDrag(x.file); };
}
const pickHtml = (x) => `<input type="checkbox" class="pick" aria-label="Select ${esc(displayName(x))}">`;
function wirePick(el, x) {
  const c = el.querySelector('.pick');
  c.onchange = () => { if (c.checked) picked.add(x.file); else picked.delete(x.file); updateSel(); };
}
const ACTS = `<div class="acts">
      <button data-a="edit">${ICON.edit} Edit</button>
      <button data-a="share" class="icon" aria-label="Share" title="Share">${ICON.share}</button>
      <button data-a="more" class="icon" aria-label="More" title="More">${ICON.more}</button>
    </div>`;
// List view: thumbnail, name, what it is, then length and size in their own column.
function itemRow(x) {
  const el = document.createElement('article'); el.className = 'item row' + (freshUntil.has(x.file) ? ' fresh' : ''); el.dataset.file = x.file;
  const g = gameOf(x), when = `${dayLabel(x.mtime)} ${timeOf(x.mtime)}`;
  el.innerHTML = `${pickHtml(x)}${thumbHtml(x)}
    <div class="meta"><span class="name" title="${esc(x.name)}">${esc(displayName(x))}</span>
      <span class="sub">${esc(when)}${g ? ' · ' + esc(g) : ''}<span class="m"> · ${x.duration ? fmtDur(x.duration) + ' · ' : ''}${fmtSize(x.size)}</span></span></div>
    <div class="cs">${x.kind === 'clip' ? '' : `<span class="tag ${x.kind}"><i></i>${KIND[x.kind].toUpperCase()}</span>`}${starred(x) ? `<span class="rstar" aria-label="Starred">${ICON.star}</span>` : ''}</div>
    <span class="num">${x.duration ? fmtDur(x.duration) : ''}<br>${fmtSize(x.size)}</span>
    ${ACTS}`;
  wireThumb(el, x); wirePick(el, x);
  wireActions(el, x, el.querySelector('.name'));
  return el;
}
function itemCard(x) {
  const el = document.createElement('article'); el.className = 'item' + (freshUntil.has(x.file) ? ' fresh' : ''); el.dataset.file = x.file;
  el.innerHTML = `${pickHtml(x)}${thumbHtml(x)}
    <div class="meta"><span class="name" title="${esc(x.name)}">${esc(displayName(x))}</span>
      <span class="sub">${displayName(x) !== x.name ? '' : timeOf(x.mtime) + ' · '}${fmtSize(x.size)}</span></div>
    ${ACTS}`;
  wireThumb(el, x); wirePick(el, x);
  wireActions(el, x, el.querySelector('.name'));
  return el;
}
let openMenu = null;
function closeMenu() {
  if (!openMenu) return;
  openMenu.el.remove(); openMenu.host.classList.remove('open'); openMenu = null;
  // Redraw after this click is handled (it may be opening another card's menu).
  if (libPending) setTimeout(() => { if (libPending) renderLib(); }, 0);
}
document.addEventListener('click', (e) => { if (openMenu && !openMenu.el.contains(e.target) && !e.target.closest('[data-a="more"]')) closeMenu(); });
function wireActions(el, x, nameEl) {
  el.querySelectorAll('[data-a]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    const a = b.dataset.a;
    if (a === 'edit') busted.openEditor(x.file);
    if (a === 'share') openShare(x);
    if (a === 'more') {
      const host = b.parentElement;
      if (openMenu && openMenu.host === host) { closeMenu(); return; }
      closeMenu();
      const m = document.createElement('div'); m.className = 'menu'; m.setAttribute('role', 'menu');
      m.innerHTML = `<button role="menuitem" data-m="star">${starred(x) ? ICON.star + ' Unstar' : ICON.starO + ' Star (keep forever)'}</button><button role="menuitem" data-m="rename">Rename</button><button role="menuitem" data-m="game">Change game</button><button role="menuitem" data-m="folder">Show in folder</button><button role="menuitem" data-m="delete" class="dz">Delete</button>`;
      host.appendChild(m); host.classList.add('open'); openMenu = { el: m, host };
      m.querySelectorAll('button').forEach((mb) => mb.onclick = async (ev) => {
        ev.stopPropagation();
        const k = mb.dataset.m;
        if (k === 'star') { closeMenu(); await busted.setStar(x.file, !starred(x)); }
        if (k === 'rename') { renaming = true; closeMenu(); startRename(nameEl, x); }
        if (k === 'game') { renaming = true; closeMenu(); startGameEdit(nameEl, x); }
        if (k === 'folder') { closeMenu(); busted.showFile(x.file); }
        if (k === 'delete') {
          if (!mb.dataset.sure) { mb.dataset.sure = '1'; mb.textContent = 'Click again to delete'; return; }
          closeMenu();
          if (!(await busted.libDelete(x.file))) alert('Could not delete this video. It may be open in another app.');
        }
      });
    }
  });
}
// Which game is this from? Enter saves, Esc cancels, empty = no game.
function startGameEdit(nameEl, x) {
  const inp = document.createElement('input'); inp.type = 'text'; inp.value = gameOf(x); inp.maxLength = 40;
  inp.placeholder = 'Game (empty = none)'; inp.setAttribute('aria-label', 'Game for this video'); inp.style.minHeight = '32px'; inp.style.width = '100%';
  nameEl.replaceWith(inp); inp.focus(); inp.select();
  renaming = true;
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    renaming = false;
    const v = inp.value.trim();
    if (save && v !== gameOf(x)) { if (!(await busted.setGame(x.file, v))) alert('Could not change the game for this video.'); }
    loadLib();
  };
  inp.onkeydown = (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); };
  inp.onblur = () => finish(true);
}
function startRename(nameEl, x) {
  const inp = document.createElement('input'); inp.type = 'text'; inp.value = x.name; inp.setAttribute('aria-label', 'New name'); inp.style.minHeight = '32px'; inp.style.width = '100%';
  nameEl.replaceWith(inp); inp.focus(); inp.select();
  renaming = true;
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    renaming = false;
    if (save && inp.value.trim() && inp.value.trim() !== x.name) { const r = await busted.libRename(x.file, inp.value.trim()); if (!r.ok) alert(r.msg); }
    loadLib();
  };
  inp.onkeydown = (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); };
  inp.onblur = () => finish(true);
}

// ---------- player ----------
let playing = null;
function openPlayer(x) { playing = x; $('playerName').textContent = displayName(x); $('video').src = x.url; $('player').classList.add('open'); modalOpened($('video')); $('video').play().catch(() => {}); }
function closePlayer() { if (!$('player').classList.contains('open')) return; $('video').pause(); $('video').removeAttribute('src'); $('video').load(); $('player').classList.remove('open'); modalClosed(); }
$('closePlayer').onclick = closePlayer;
$('pEdit').onclick = () => { if (playing) busted.openEditor(playing.file); closePlayer(); };
$('pShare').onclick = () => { const x = playing; closePlayer(); if (x) openShare(x); };
$('pFolder').onclick = () => { if (playing) busted.showFile(playing.file); };
$('player').onclick = (e) => { if (e.target === $('player')) closePlayer(); };
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || capturing) return;
  if ($('player').classList.contains('open')) closePlayer();
  else if ($('shareDlg').classList.contains('open') && !sharing) closeShare();
  else if (setupOpen) setupLater();
  else if (tourOpen) endTour();
  else if (openMenu) closeMenu();
  else if (picked.size) clearPicks();
});
busted.onLibraryChanged(loadLib);
setInterval(() => { if (page !== 'settings') loadLib(); }, 60000); // pick up files added outside Busted

// ---------- share: a copy small enough to send ----------
let shareItem = null, shareMB = 10, sharing = false;
function openShare(x) {
  shareItem = x; sharing = false;
  $('shareWhat').textContent = `${displayName(x)} · ${fmtDur(x.duration)} · ${fmtSize(x.size)} now`;
  $('shareRun').hidden = true; $('shareDone').hidden = true; $('shareDone').innerHTML = '';
  $('shareGo').hidden = false; $('shareGo').disabled = false; $('sizes').hidden = false;
  // Sizes it can't fit in say so up front (same numbers as the export).
  const snd = !Array.isArray(x.tracks) || x.tracks.length > 0, len = x.duration || 0;
  const ok = [];
  $('sizes').querySelectorAll('button').forEach((b) => {
    const mb = Number(b.dataset.mb), span = b.querySelector('span');
    if (!b.dataset.label) b.dataset.label = span.textContent;
    const fits = !len || BustedLimits.fits(mb, len, snd);
    b.disabled = !fits; b.classList.toggle('nofit', !fits);
    span.textContent = fits ? `${b.dataset.label} · up to ${fmtDur(BustedLimits.maxSecondsFor(mb, snd))}` : `Too long · max ${fmtDur(BustedLimits.maxSecondsFor(mb, snd))}`;
    if (fits) ok.push(mb);
  });
  if (!ok.length) {
    $('shareGo').hidden = true;
    const d = $('shareDone'); d.hidden = false;
    d.innerHTML = '<div class="result bad"><div>Too long for any of these sizes. Open it, trim it, and pick a size there.</div></div><div class="row" style="margin-top:8px"><button id="shareTrim" class="primary">Open to trim</button></div>';
    $('shareTrim').onclick = () => { const f = x.file; closeShare(); busted.openEditor(f); };
  }
  pickSize(ok.includes(shareMB) ? shareMB : ok[0] || shareMB);
  $('shareDlg').classList.add('open');
  modalOpened($('sizes').querySelector('.on:not(:disabled)') || $('shareTrim') || $('shareClose'));
}
function pickSize(mb) { shareMB = mb; $('sizes').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.mb) === mb)); }
$('sizes').querySelectorAll('button').forEach((b) => b.onclick = () => pickSize(Number(b.dataset.mb)));
function closeShare() { if (!$('shareDlg').classList.contains('open')) return; $('shareDlg').classList.remove('open'); modalClosed(); }
$('shareClose').onclick = async () => { if (sharing) { await busted.shareCancel(); return; } closeShare(); };
busted.onShareProgress((p) => { $('shareBar').style.width = Math.round(p * 100) + '%'; });
$('shareGo').onclick = async () => {
  if (!shareItem || sharing) return;
  sharing = true;
  $('shareGo').disabled = true; $('sizes').hidden = true; $('shareRun').hidden = false; $('shareBar').style.width = '0%';
  $('shareMsg').textContent = `Making a ${shareMB} MB copy…`; $('shareClose').textContent = 'Stop';
  let r;
  try { r = await busted.shareExport(shareItem.file, shareMB); } catch (e) { r = { ok: false, msg: String(e.message || e) }; }
  sharing = false; $('shareClose').textContent = 'Close'; $('shareRun').hidden = true; $('shareGo').hidden = true;
  const d = $('shareDone'); d.hidden = false;
  if (!r.ok) {
    d.innerHTML = `<div class="result bad">${esc(r.msg.replace(/^Error invoking remote method[^:]*: (Error: )?/, ''))}</div>`;
    $('sizes').hidden = false; $('shareGo').hidden = false; $('shareGo').disabled = false;
    // Too big for this size: offer the next size that's left, or trimming it.
    if (/Too long to fit|Could not get it under/i.test(r.msg)) {
      const next = [...$('sizes').querySelectorAll('button')].map((b) => b.disabled ? 0 : Number(b.dataset.mb)).find((mb) => mb > shareMB);
      const x = shareItem;
      d.insertAdjacentHTML('beforeend', `<div class="row" style="margin-top:8px">${next ? `<button id="shareNext">Try ${next} MB</button>` : ''}<button id="shareTrim">Open to trim</button></div>`);
      if (next) $('shareNext').onclick = () => { pickSize(next); d.hidden = true; d.innerHTML = ''; $('shareGo').focus(); };
      $('shareTrim').onclick = () => { closeShare(); busted.openEditor(x.file); };
    }
    return;
  }
  d.innerHTML = `<div class="dragme" draggable="true">${ICON.share}<div><b>Ready: ${fmtSize(r.size)}</b><br><span>Drag this box into a Discord chat to send it</span></div></div><div class="row" style="margin-top:8px"><button id="shareShow">Show in folder</button></div>`;
  d.querySelector('.dragme').ondragstart = (e) => { e.preventDefault(); busted.startDrag(r.file); };
  $('shareShow').onclick = () => busted.showFile(r.file);
};

// ---------- settings ----------
function trackState(s, k) {
  if (!s.config.mix[k].on) return ['Left out of clips', ''];
  if (s.status.state !== 'on') return ['Waiting for capture', ''];
  if (!s.hasAudio) return ['No sound right now', 'bad'];
  if (k === 'game' && s.soundMode === 'system') return ['Coming in (Discord is mixed in here)', 'ok'];
  const v = s.sources ? s.sources[k] : null;
  if (v === 'capturing') return ['Coming in', 'ok'];
  if (v === 'unavailable') return ['Not working', 'bad'];
  if (v === 'waiting') return [k === 'discord' ? 'Discord is not open' : 'Waiting for sound', ''];
  return ['', ''];
}
function renderSettings(s) {
  const pills = $('minPills');
  const opts = [1, 3, 5, 10, 15]; if (!opts.includes(s.config.minutes)) opts.push(s.config.minutes);
  opts.sort((a, b) => a - b);
  if (pills.dataset.k !== opts.join()) { // rebuild only when the choices change, so focus stays put
    pills.dataset.k = opts.join(); pills.innerHTML = '';
    for (const n of opts) { const c = document.createElement('button'); c.textContent = n + ' min'; c.dataset.v = n; c.onclick = async () => render(await busted.setMinutes(n)); pills.appendChild(c); }
  }
  pills.querySelectorAll('button').forEach((c) => { const on = Number(c.dataset.v) === s.config.minutes; c.classList.toggle('on', on); c.setAttribute('aria-pressed', String(on)); });
  if (capturing !== 'clip') $('hk-clip').innerHTML = `<kbd>${keyLabel(s.config.hotkey)}</kbd> Change`;
  if (capturing !== 'rec') $('hk-rec').innerHTML = `<kbd>${keyLabel(s.config.recHotkey)}</kbd> Change`;
  const hk = s.hotkeysOk || {};
  $('hkNoteClip').hidden = hk.hotkey !== false; $('hkNoteClip').textContent = 'Another app is using this shortcut. Pick a different one.';
  $('hkNoteRec').hidden = hk.recHotkey !== false; $('hkNoteRec').textContent = 'Another app is using this shortcut. Pick a different one.';
  renderScreen2(s);
  $('recBadge').checked = s.config.showRecBadge !== false;
  $('folder').textContent = s.config.clipsDir;
  $('freeTxt').textContent = s.disk && s.disk.free != null ? `${fmtGB(s.disk.free)} free on this drive` : '';
  $('auto').checked = !!s.config.startWithWindows;
  $('beep').checked = s.config.beep !== false;
  $('cleanOn').checked = !!s.config.cleanup.on;
  if (document.activeElement !== $('cleanGb')) {
    if (![...$('cleanGb').options].some((o) => Number(o.value) === s.config.cleanup.gb)) { const o = document.createElement('option'); o.textContent = s.config.cleanup.gb; $('cleanGb').appendChild(o); }
    $('cleanGb').value = String(s.config.cleanup.gb);
  }
  $('fpsSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === s.config.fps));
  $('qSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === s.config.quality));
  if (document.activeElement !== $('monitor') && [...$('monitor').options].some((o) => Number(o.value) === s.config.monitor)) $('monitor').value = String(s.config.monitor);
  $('aboutTxt').textContent = `Busted ${s.version} · running from ${s.exe}`;
  $('copyNote').hidden = !s.otherCopy;
  $('copyNote').textContent = s.otherCopy ? `There is another copy of Busted installed at ${s.otherCopy}. Keep just one so they don’t get mixed up.` : '';
  $('rerunSetup').textContent = s.config.setupSkipped ? 'Run the check (skipped before)' : 'Run the check';
  renderCaptureNote(s); renderSound(s); renderVoice(s);
}
// The optional second recorder for the screen that isn't picked above.
function renderScreen2(s) {
  const t = s.screen2 || {}, on = !!s.config.screen2;
  $('screen2On').checked = on;
  $('screen2On').disabled = !on && t.screens < 2;
  const note = $('screen2Note');
  note.className = 'fieldnote';
  if (t.screens < 2) note.textContent = 'Only one screen is connected.';
  else if (!on) note.textContent = '';
  else if (t.index < 0) { note.className = 'fieldnote bad'; note.textContent = 'The screen picked above isn’t connected. Pick one, then the second screen is recorded too.'; }
  else if (s.basicCapture) note.textContent = 'Paused: the main screen uses basic capture, which already records the whole desktop.';
  else if (t.error) { note.className = 'fieldnote bad'; note.textContent = `Screen ${t.index + 1} can’t be kept: ${t.error}`; }
  else if (t.stalled) { note.className = 'fieldnote bad'; note.textContent = `Screen ${t.index + 1} can’t be seen right now. Busted keeps trying.`; }
  else if (t.running) note.innerHTML = `<span class="dot on"></span><span>Also recording screen ${t.index + 1}${t.encoder ? ' with ' + esc(t.encoder) : ''} · save it with <kbd>${esc(keyLabel(s.config.hotkey2))}</kbd></span>`;
  else if (s.status.state === 'on') note.innerHTML = `<span class="dot starting"></span><span>Starting screen ${t.index + 1}…</span>`;
  else note.textContent = `Screen ${t.index + 1} is recorded while replay is on.`;
  $('hkRow2').hidden = !on;
  $('hkSub2').textContent = t.index >= 0 ? `Screen ${t.index + 1} · keeps its last few minutes` : 'Keeps its last few minutes';
  if (capturing !== 'clip2') $('hk-clip2').innerHTML = `<kbd>${esc(keyLabel(s.config.hotkey2))}</kbd> Change`;
  const hk = s.hotkeysOk || {};
  $('hkNoteClip2').hidden = !on || hk.hotkey2 !== false;
  $('hkNoteClip2').textContent = 'This shortcut isn’t working (another app or another Busted action uses it). Pick a different one.';
}
$('screen2On').onchange = async (e) => { $('screen2Note').textContent = e.target.checked ? 'Starting…' : 'Stopping…'; render(await busted.setOption('screen2', e.target.checked)); };
let captureKey = null;
function renderCaptureNote(s) {
  const state = s.status.state, el = $('captureNote');
  const key = state + '|' + s.status.kind + '|' + s.status.text + '|' + s.encoder + '|' + s.basicCapture;
  if (key === captureKey) return; captureKey = key;
  el.innerHTML = ''; el.className = 'fieldnote';
  if (state === 'on') {
    el.innerHTML = `<span class="dot on"></span><span>Capturing${s.encoder ? ' with ' + esc(s.encoder) : ''}</span>`;
    if (s.basicCapture) { el.className = 'fieldnote bad'; el.innerHTML = '<span>Using basic capture (slower): your graphics card’s capture didn’t work on this screen. Some games may look choppy.</span>'; }
  } else if (state === 'starting') el.innerHTML = `<span class="dot starting"></span><span>${esc(s.status.text)}</span>`;
  else if (s.status.kind === 'paused') el.innerHTML = '<span class="dot off"></span><span>Replay is paused</span>';
  else { el.className = 'fieldnote bad'; el.innerHTML = `<span>${esc(s.status.text)}</span>`; el.appendChild(detailsToggle(el)); }
}
$('choose').onclick = async () => render(await busted.chooseFolder());
$('auto').onchange = async (e) => render(await busted.setAutostart(e.target.checked));
$('beep').onchange = async (e) => render(await busted.setOption('beep', e.target.checked));
$('recBadge').onchange = async (e) => render(await busted.setOption('showRecBadge', e.target.checked));
const setCleanup = async () => render(await busted.setOption('cleanup', { on: $('cleanOn').checked, gb: Number($('cleanGb').value) }));
$('cleanOn').onchange = setCleanup; $('cleanGb').onchange = setCleanup;
$('fpsSeg').querySelectorAll('button').forEach((b) => b.onclick = async () => render(await busted.setCapture({ fps: Number(b.dataset.v) })));
$('qSeg').querySelectorAll('button').forEach((b) => b.onclick = async () => render(await busted.setCapture({ quality: b.dataset.v })));
$('monitor').onchange = async (e) => { $('shot').textContent = 'Switching screen…'; render(await busted.setCapture({ monitor: Number(e.target.value) })); preview(); };
async function preview() {
  $('shot').className = 'shot'; $('shot').textContent = 'Taking a picture…';
  const r = await busted.previewMonitor(Number($('monitor').value));
  if (r.ok) { $('shot').className = 'shot has'; $('shot').innerHTML = ''; const img = document.createElement('img'); img.src = r.url; img.alt = 'What Busted sees on this screen'; $('shot').appendChild(img); }
  else $('shot').textContent = 'Couldn’t see this screen: ' + r.msg;
}
$('previewBtn').onclick = preview;
let monitorList = null, micList = null;
async function fillMonitors(sel) {
  if (!monitorList) monitorList = await busted.listMonitors();
  sel.innerHTML = monitorList.map((m) => `<option value="${m.index}">Screen ${m.index + 1} · ${m.width}×${m.height}${m.primary ? ' (main)' : ''}</option>`).join('');
  if (st) sel.value = String(st.config.monitor);
}
let monitorsLoaded = false;
async function loadMonitors() {
  if (monitorsLoaded) return; monitorsLoaded = true;
  await fillMonitors($('monitor'));
  preview();
}

for (const id of ['hk-clip', 'hk-rec', 'hk-clip2']) {
  $(id).onclick = () => { capturing = $(id).dataset.which; $(id).classList.add('capturing'); $(id).innerHTML = 'Press keys…'; $('hkmsg').textContent = 'Hold Ctrl / Alt / Shift and press a key. Esc to cancel.'; };
}
const keyName = (e) => {
  const k = e.key;
  if (/^F\d{1,2}$/.test(k)) return k;
  if (/^[a-z0-9]$/i.test(k)) return k.toUpperCase();
  return { ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Delete: 'Delete' }[k] || null;
};
window.addEventListener('keydown', async (e) => {
  if (!capturing) return;
  e.preventDefault();
  const which = capturing, btn = hkBtn(which);
  if (e.key === 'Escape') { capturing = null; btn.classList.remove('capturing'); $('hkmsg').textContent = ''; render(st); return; }
  const key = keyName(e); if (!key) return;
  const mods = []; if (e.ctrlKey) mods.push('Ctrl'); if (e.altKey) mods.push('Alt'); if (e.shiftKey) mods.push('Shift');
  if (!mods.length && !/^F\d/.test(key)) { $('hkmsg').innerHTML = '<span class="err">Add Ctrl, Alt or Shift so it doesn’t fire while you type.</span>'; return; }
  const accel = [...mods, key].join('+');
  capturing = null; btn.classList.remove('capturing');
  const r = await busted.setHotkey(which, accel);
  $('hkmsg').innerHTML = r.ok ? `Shortcut is now <kbd>${keyLabel(accel)}</kbd>` : `<span class="err">${esc(r.msg)}</span>`;
  render(r.state);
});

const TRACKS = [['game', 'PC sound', 'Game and everything else except Discord'], ['mic', 'You', 'Your mic'], ['discord', 'Discord', 'Your friends']];
const rows = {};
for (const [k, label] of TRACKS) {
  const r = document.createElement('div'); r.className = 'track';
  r.innerHTML = `<input type="checkbox" aria-label="Include ${label} in clips"><span class="tname"><span class="chip ${k}" style="padding:0;background:none"><i></i></span><span>${label}<span class="note"></span></span></span><div class="meter"><i style="background:${TRACK_INFO[k][1]}"></i></div><input type="range" min="0" max="200" step="5" aria-label="${label} volume in the mix"><span class="vol"></span>`;
  const chk = r.children[0], meter = r.children[2], range = r.children[3], vol = r.children[4];
  chk.onchange = async () => render(await busted.setTrack(k, { on: chk.checked }));
  range.oninput = () => { vol.textContent = range.value + '%'; };
  range.onchange = async () => render(await busted.setTrack(k, { vol: Number(range.value) }));
  rows[k] = { chk, bar: meter.firstChild, range, vol, note: r.querySelector('.note') };
  $('tracks').appendChild(r);
}
let soundKey = null;
function renderSound(s) {
  for (const [k] of TRACKS) {
    const t = s.config.mix[k], row = rows[k];
    row.chk.checked = t.on;
    if (document.activeElement !== row.range) { row.range.value = t.vol; row.vol.textContent = t.vol + '%'; }
    row.range.disabled = !t.on;
    const [txt, cls] = trackState(s, k); row.note.textContent = txt; row.note.className = 'note ' + cls;
  }
  const noSound = s.status.state === 'on' && !s.hasAudio;
  const key = noSound ? 'none' : s.soundMode === 'system' ? 'system' : '';
  if (key !== soundKey) {
    soundKey = key; const n = $('soundNote'); n.innerHTML = ''; n.hidden = !key;
    if (key === 'none') { n.className = 'fieldnote bad'; n.innerHTML = '<span>Clips are being saved without sound right now.</span>'; n.appendChild(detailsToggle(n)); }
    if (key === 'system') { n.className = 'fieldnote'; n.textContent = 'This Windows can’t separate Discord, so your friends are in the PC sound track.'; }
  }
  if (document.activeElement !== $('mic') && [...$('mic').options].some((o) => o.value === s.config.micId)) $('mic').value = s.config.micId;
}
async function fillMics(sel) {
  if (!micList) micList = await busted.listMics();
  sel.innerHTML = '<option value="default">Windows default</option>';
  for (const m of micList) { const o = document.createElement('option'); o.value = m.id; o.textContent = m.name + (m.default ? ' (default)' : ''); sel.appendChild(o); }
  if (st) sel.value = st.config.micId;
  if (sel.selectedIndex < 0) sel.value = 'default';
}
let micsLoaded = false;
async function loadMics() { if (micsLoaded) return; micsLoaded = true; await fillMics($('mic')); }
$('mic').onchange = async (e) => render(await busted.setMic(e.target.value));

function renderVoice(s) {
  const v = s.config.voice;
  $('voiceOn').checked = v.on;
  $('voiceBox').hidden = !v.on;
  if (document.activeElement !== $('phrase')) $('phrase').value = v.phrase;
  if (document.activeElement !== $('sens')) $('sens').value = v.sensitivity;
  const vs = s.voice || {};
  $('voiceStatus').className = 'fieldnote' + (vs.state === 'error' ? ' err' : '');
  $('voiceStatus').innerHTML = vs.state === 'error'
    ? `<span>${esc(vs.msg)}${/English/.test(vs.msg) ? '<br>Fix: Windows Settings › Time &amp; language › Language › add <b>English (United States)</b> with <b>Speech</b>, then turn this off and on.' : ''}</span>`
    : esc(vs.msg || '');
  const last = vs.last;
  $('heard').hidden = !(v.on && last);
  if (last) { $('heard').className = 'heard' + (last.hit ? ' hit' : ''); $('heard').textContent = `Last heard: ${last.text ? '“' + last.text + '”' : 'something else'} · ${Math.round(last.confidence * 100)}% sure${last.saved ? ' → clip saved' : last.hit ? ' → heard it' : ''}`; }
}
$('voiceOn').onchange = async (e) => render(await busted.setVoice({ on: e.target.checked }));
$('phrase').onchange = async (e) => render(await busted.setVoice({ phrase: e.target.value }));
$('sens').onchange = async (e) => render(await busted.setVoice({ sensitivity: e.target.value }));
// Keep the details log fresh while it is open.
let logTimer = null;
$('logBox').addEventListener('toggle', async (e) => {
  clearInterval(logTimer);
  if (!e.target.open) return;
  const refresh = async () => { try { $('log').textContent = await busted.getLog(); } catch {} };
  await refresh(); logTimer = setInterval(refresh, 3000);
});
$('copyLog').onclick = async () => {
  try { await navigator.clipboard.writeText(`Busted ${st ? st.version : ''}\n` + $('log').textContent); $('copyLog').textContent = 'Copied'; setTimeout(() => { $('copyLog').textContent = 'Copy details'; }, 1500); } catch {}
};

// ---------- main ----------
function render(s) { if (!s) return; const first = !st; st = s; noteSaves(s); renderTop(s); renderSettings(s); if (first) renderLib(); }
busted.onState(render);
busted.getState().then(render);
loadLib();
go(location.hash ? location.hash.slice(1) : 'library');
