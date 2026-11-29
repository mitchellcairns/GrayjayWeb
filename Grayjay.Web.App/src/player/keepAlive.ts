// Keeps the phone from putting the app to sleep between two videos while the screen is off.
// Android treats the app as "playing media" only while something plays. At the end of a video that status is dropped
// within seconds, and with it the app's network access, so the next video in the queue couldn't load. A loop of tone
// far too quiet (and too low) to hear fills the gap until the next video plays.
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const MAX_MS = 5 * 60 * 1000; // never hold the phone awake for longer than this

let audio: HTMLAudioElement | null = null;
let limit: number | undefined, stopTimer: number | undefined;

function toneUrl() {
  // 10 s (Android only shows/keeps media longer than 5 s) of a 30 Hz tone at about -67 dBFS: not digital silence,
  // which Chrome counts as "not playing".
  const rate = 8000, n = rate * 10, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(14 * Math.sin((2 * Math.PI * 30 * i) / rate)), true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

export const keepAlive = {
  /** Only does something while the page is hidden. (iPhone: a second sound can stop the video, so not there.) */
  start() {
    clearTimeout(stopTimer); stopTimer = undefined;
    if (isIOS || document.visibilityState === "visible" || (audio && !audio.paused)) return;
    if (!audio) { audio = new Audio(toneUrl()); audio.loop = true; }
    audio.play().catch((e) => console.warn("keep-alive", e));
    clearTimeout(limit);
    limit = window.setTimeout(() => keepAlive.stop(), MAX_MS);
  },
  stop() {
    clearTimeout(limit); clearTimeout(stopTimer); stopTimer = undefined;
    audio?.pause();
  },
  /** The next video is playing: overlap a little so there's never a moment without sound. */
  stopSoon() {
    if (!audio || audio.paused || stopTimer) return;
    stopTimer = window.setTimeout(() => keepAlive.stop(), 3000);
  },
  active: () => !!audio && !audio.paused,
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") keepAlive.stop(); });
