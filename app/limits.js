// Busted — how long a video can be to fit in a file size (e.g. 10 MB for Discord).
// One copy of the numbers, used by the export (editor-core.js) and by the pages
// that offer sizes, so what the page promises is what the export does.
(function (root) {
  const KEEP = 0.94;          // 6% of the size is left for the file's own overhead
  const MIN_VIDEO_KBPS = 200; // below this the picture falls apart
  const LOW_AUDIO_KBPS = 64;  // sound bitrate when the size is tight
  // Seconds of video that still fit (not rounded).
  const limit = (mb, hasAudio) => (mb * 8000 * KEEP) / (MIN_VIDEO_KBPS + (hasAudio ? LOW_AUDIO_KBPS : 0));
  const api = {
    KEEP,
    fits: (mb, secs, hasAudio) => !(mb > 0) || secs <= limit(mb, hasAudio),
    maxSecondsFor: (mb, hasAudio) => Math.floor(limit(mb, hasAudio)),
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BustedLimits = api;
})(this);
