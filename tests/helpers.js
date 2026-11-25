// Shared bits for Busted's tests (run with tests/run.sh; needs ffmpeg on PATH).
const fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process');
const APP = path.join(__dirname, '..', 'app');
const { Recorder } = require(path.join(APP, 'recorder.js'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function tmp(name) { const d = path.join(os.tmpdir(), 'busted-test-' + name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); return d; }
// A fake screen: a moving test picture that runs in real time.
const SCREEN = (w = 320, h = 240, fps = 10) => [{ id: 'x264', label: 'Test screen', filter: `testsrc2=size=${w}x${h}:rate=${fps},realtime[v]`, codec: ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] }];
function probe(f) {
  const t = spawnSync('ffmpeg', ['-hide_banner', '-i', f], { encoding: 'utf8' }).stderr;
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(t);
  return { duration: d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : null, audio: (t.match(/: Audio:/g) || []).length, text: t };
}
// Freeze / unfreeze a process (a stuck capture). Unix has signals for it; on Windows
// PowerShell calls NtSuspendProcess / NtResumeProcess.
function freezeProc(pid, on) {
  if (process.platform !== 'win32') { process.kill(pid, on ? 'SIGSTOP' : 'SIGCONT'); return; }
  const cs = 'using System;using System.Runtime.InteropServices;public static class P{[DllImport("ntdll.dll")]public static extern int NtSuspendProcess(IntPtr h);[DllImport("ntdll.dll")]public static extern int NtResumeProcess(IntPtr h);}';
  const ps = `Add-Type '${cs}'; $h = (Get-Process -Id ${Number(pid)}).Handle; exit [P]::${on ? 'NtSuspendProcess' : 'NtResumeProcess'}($h)`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) throw new Error('could not ' + (on ? 'freeze' : 'unfreeze') + ' process ' + pid + ': ' + (r.stderr || r.status));
}
let failed = 0;
function check(ok, what) { console.log((ok ? '  ok   ' : '  FAIL ') + what); if (!ok) { failed++; process.exitCode = 1; } }
module.exports = { APP, Recorder, wait, tmp, SCREEN, probe, check, freezeProc, fakeHelper: path.join(__dirname, 'fake-sound-helper.js') };
