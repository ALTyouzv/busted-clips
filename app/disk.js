// Busted — how much disk space is left, and what to do about it.
// Pure Node; statfs can be swapped in tests.
const fs = require('fs');
const path = require('path');

const GB = 1024 ** 3;
const WARN_FREE = 5 * GB;    // below this: warn
const STOP_FREE = 1.5 * GB;  // below this: pause replay, refuse to record

// Free bytes on the drive holding `dir` (it may not exist yet). null if unknown.
function freeBytes(dir, statfs) {
  statfs = statfs || fs.statfsSync;
  try {
    let d = path.resolve(dir);
    while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
    const st = statfs(d);
    return st.bavail * st.bsize;
  } catch { return null; }
}

// The lowest free space among the folders Busted writes to.
function diskStatus(dirs, statfs) {
  const free = Math.min(...dirs.map((d) => freeBytes(d, statfs)).filter((x) => x !== null), Infinity);
  if (!Number.isFinite(free)) return { free: null, low: false, full: false };
  return { free, low: free < WARN_FREE, full: free < STOP_FREE };
}

// Is there room to write `bytes` more into `dir` and still keep a safety margin?
function enoughSpaceFor(dir, bytes, statfs) {
  const f = freeBytes(dir, statfs);
  return f === null || f - bytes > STOP_FREE / 2;
}

module.exports = { GB, WARN_FREE, STOP_FREE, freeBytes, diskStatus, enoughSpaceFor };
