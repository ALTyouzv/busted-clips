// Busted — script for rec.html (kept out of the page so the page can forbid inline code).
// Shows how long you've been recording, or that the recording is paused
// because the screen can't be seen right now.
busted.onRecTime((m) => {
  const s = typeof m === 'number' ? m : m.secs;
  const h = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  document.getElementById('l').textContent = m && m.interrupted ? 'REC interrupted' : 'REC';
  document.getElementById('t').textContent = m && m.interrupted ? '' : (h ? `${h}:${String(mm).padStart(2, '0')}:${x}` : `${mm}:${x}`);
  document.body.classList.toggle('interrupted', !!(m && m.interrupted));
});
