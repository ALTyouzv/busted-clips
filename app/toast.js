// Busted — script for toast.html (kept out of the page so the page can forbid inline code).
let ctx = null; // one sound device for all beeps (the toast window stays open)
function beep(ok) {
  try {
    if (!ctx) ctx = new AudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination); o.type = 'sine';
    o.frequency.setValueAtTime(ok ? 880 : 330, ctx.currentTime);
    if (ok) o.frequency.setValueAtTime(1320, ctx.currentTime + 0.09);
    g.gain.setValueAtTime(0.12, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    o.onended = () => { o.disconnect(); g.disconnect(); };
    o.start(); o.stop(ctx.currentTime + 0.26);
  } catch {}
}
// A different picture for each kind of message.
const ICONS = {
  ok: '<path d="m5 12 5 5L20 7"></path>',
  warn: '<path d="M12 7v6M12 17h.01"></path>',
  rec: '<circle cx="12" cy="12" r="5" fill="currentColor" stroke="none"></circle>',
  info: '<path class="spin" d="M12 3a9 9 0 1 0 9 9"></path>',
};
busted.onToast(({ title, body, kind, beep: wantBeep }) => {
  const t = document.getElementById('t');
  t.className = 't ' + (kind || ''); t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  document.getElementById('icon').innerHTML = ICONS[kind] || ICONS.ok;
  document.getElementById('ti').textContent = title;
  document.getElementById('b').textContent = body;
  if (wantBeep && (kind === 'ok' || kind === 'rec' || kind === 'warn')) beep(kind !== 'warn');
});
