#!/usr/bin/env node
// Pretend busted-audio.exe: makes 3 pipes and streams tones into them.
const fs = require('fs'), { execSync } = require('child_process');
const args = process.argv.slice(2);
if (args[0] === 'list-mics') { console.log(JSON.stringify([{ id: 'default', name: 'Fake mic' }])); process.exit(0); }
const freq = { game: 300, mic: 500, discord: 700 };
const tone = (n, ws) => {
  let t = 0;
  setInterval(() => { // 100 ms of 48 kHz stereo s16le
    const b = Buffer.alloc(4800 * 4);
    for (let i = 0; i < 4800; i++) { const v = Math.round(3000 * Math.sin(2 * Math.PI * freq[n] * (t++) / 48000)); b.writeInt16LE(v, i * 4); b.writeInt16LE(v, i * 4 + 2); }
    ws.write(b);
  }, 100);
};
const pipes = {};
if (process.platform === 'win32') {
  // Windows: named pipes, like the real helper (ffmpeg opens \\.\pipe\... as a file).
  const net = require('net');
  let left = 3;
  for (const n of Object.keys(freq)) {
    const p = `\\\\.\\pipe\\fakeaudio-${process.pid}-${n}`; pipes[n] = p;
    const srv = net.createServer((sock) => { sock.on('error', () => process.exit(0)); sock.on('close', () => process.exit(0)); tone(n, sock); });
    srv.listen(p, () => { if (--left === 0) console.log(JSON.stringify({ type: 'ready', pipes })); });
  }
} else {
  const dir = '/tmp/fakeaudio_' + process.pid; fs.mkdirSync(dir, { recursive: true });
  for (const n of Object.keys(freq)) { const p = dir + '/' + n; execSync('mkfifo ' + p); pipes[n] = p; }
  console.log(JSON.stringify({ type: 'ready', pipes }));
  for (const n of Object.keys(pipes)) { const ws = fs.createWriteStream(pipes[n]); ws.on('error', () => process.exit(0)); tone(n, ws); }
}
process.stdin.on('end', () => process.exit(0)); process.stdin.resume();
