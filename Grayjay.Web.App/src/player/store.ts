// Global playback state. There is exactly one <video> in the app (inside WatchOverlay), so playback survives navigation.
import { batch, createRoot, createSignal } from "solid-js";
import { Content, DetailsOptions, SourceDescriptor, VideoDetails, details, history as historyApi } from "../api";
import { ApiError } from "../api/client";
import { pickVideoIndex, sameAudioIndex, sameSubtitleIndex, sameVideoIndex, targetHeight } from "../lib/quality";
import { askAgain } from "../lib/askAgain";
import { stored } from "../lib/stored";
import { queue } from "./queue";
import { offline } from "../lib/offline";
import { resumeSpot, watched } from "../lib/watched";
export { stored };

export type PlayerMode = "closed" | "full" | "mini";

// ---------- Remembered preferences ----------

export interface MiniRect { x: number; y: number; w: number }

function createPrefs() {
  const [rate, setRate] = stored("gj.rate", 1);
  /** "off", "on" (any track) or a language code. */
  const [captions, setCaptions] = stored("gj.captions", "off");
  /** Floating mini-player geometry; null = default position. */
  const [mini, setMini] = stored<MiniRect | null>("gj.mini", null);
  const [volume, setVolume] = stored("gj.volume", 1);
  const [muted, setMuted] = stored("gj.muted", false);
  /** Audio only: fetch no video (saves data, lets the screen turn off). Remembered, so a podcast queue stays audio. */
  const [audioOnly, setAudioOnly] = stored("gj.audioOnly", false);
  /** Picture-in-picture automatically when you leave the app (or tab) while a video plays. */
  const [popOut, setPopOut] = stored("gj.popOutOnLeave", true);
  return { rate, setRate, captions, setCaptions, mini, setMini, volume, setVolume, muted, setMuted, audioOnly, setAudioOnly, popOut, setPopOut };
}
export const prefs = createRoot(createPrefs);

/**
 * FLIP animation for the player box: measure before a layout change, then animate from the old rect to the new one
 * so full ↔ mini morphs smoothly while the video keeps playing (no snapshot, unlike view transitions).
 */
let playerBox: HTMLElement | null = null;
export function registerPlayerBox(el: HTMLElement | null) { playerBox = el; }
function animateLayoutChange(change: () => void) {
  const el = playerBox;
  const watch = el?.closest<HTMLElement>(".watch");
  const first = el?.getBoundingClientRect();
  change();
  if (!el || !watch || !first || first.width === 0 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // Measure once Solid has applied the change (a microtask: still before anything is painted).
  queueMicrotask(() => {
    const mode = watch.dataset.mode;
    if (mode === "mini") {
      // Shrink the whole mini-player (frame, shadow, controls) from where the video was. Both are 16:9, so it scales
      // evenly. (Animating only the video inside it clipped it to the small box while the frame sat there already.)
      const last = watch.getBoundingClientRect();
      if (last.width === 0) return;
      const s = first.width / last.width;
      watch.animate(
        [
          { transformOrigin: "top left", transform: `translate(${first.left - last.left}px, ${first.top - last.top}px) scale(${s})`, borderRadius: "0px" },
          { transformOrigin: "top left", transform: "none" },
        ],
        { duration: 320, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
      );
      return;
    }
    if (mode !== "full") return;
    const last = el.getBoundingClientRect();
    if (last.width === 0 || last.height === 0) return;
    const dx = first.left - last.left, dy = first.top - last.top;
    const sx = first.width / last.width, sy = first.height / last.height;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01) return;
    el.animate(
      [
        { transformOrigin: "top left", transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, borderRadius: "12px" },
        { transformOrigin: "top left", transform: "none" },
      ],
      { duration: 340, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
    );
    // The page behind fades out instead of being covered in one frame.
    const panel = watch.querySelector<HTMLElement>(".watch-panel");
    if (panel) panel.animate({ backgroundColor: ["transparent", getComputedStyle(panel).backgroundColor] }, { duration: 220, easing: "ease-out" });
  });
}

/** [GrayjayWeb] The next video, loaded ahead of time so it can start without waiting for the network. */
export interface PreparedVideo {
  url: string; startOverride?: number; video: VideoDetails; startAt: number; source: SourceDescriptor; windowId: string; at: number;
}
const PREPARED_MAX_AGE = 10 * 60 * 1000; // stream links expire
const LOAD_RETRY_DELAYS = [1000, 2000, 5000, 10000, 20000, 30000, 60000, 60000];
const LOAD_RETRIES_VISIBLE = 3;
/** The request didn't get through (no network, server restarting), as opposed to a video that can't be played. */
const isConnectionError = (e: any) => e instanceof ApiError
  ? [408, 502, 503, 504].includes(e.status) || (e.status >= 520 && e.status <= 530)
  : e instanceof TypeError || e?.name === "AbortError" || e?.name === "NetworkError";

/**
 * [GrayjayWeb] A request can get stuck without failing: the phone's (or the tunnel's) connection died and nothing says
 * so. Waiting a minute for it looked like a video that won't load, and it took a few refreshes to get past it. So ask
 * again early, giving each try longer than the last. The server hands a repeated load the work that's already running.
 */
const LOAD_TIMEOUTS = [10000, 15000, 60000];
const SOURCE_TIMEOUTS = [6000, 12000, 30000];
/** Worth one more try by itself: another load got in between, or the source hiccuped (as opposed to "not available"). */
const isPassingError = (e: any) => e instanceof ApiError && (e.status === 409 || (e.status === 550 && e.title === "Video could not load"));

interface PlayerView {
  spot: () => number;
  /** Tells the server where you are, for good (about to leave this video). */
  save: () => void;
  /** Go there and play. Also works while the video is still loading: it then starts there. */
  seek: (seconds: number) => void;
}

interface NavBridge {
  setWatchParam: (url: string | null, replace: boolean) => void;
  back: () => void;
}

function createPlayerStore() {
  const [mode, setModeRaw] = createSignal<PlayerMode>("closed");
  const setMode = (m: PlayerMode) => { if (m !== mode()) animateLayoutChange(() => setModeRaw(m)); };
  const [url, setUrl] = createSignal<string | null>(null);
  const [preview, setPreview] = createSignal<Content | null>(null);
  const [video, setVideo] = createSignal<VideoDetails | null>(null);
  const [source, setSource] = createSignal<SourceDescriptor | null>(null);
  const [startAt, setStartAt] = createSignal(0);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = createSignal(false);
  /** True once the current video actually started playing (frames moving), so lower-priority loads can begin. */
  const [started, setStarted] = createSignal(false);
  /**
   * Which video the <video> element's media actually belongs to. While the next video loads, the element still holds
   * the old one: its position must not be saved (or reported to other devices) as the new video's.
   */
  const [mediaUrl, setMediaUrl] = createSignal<string | null>(null);

  /** The player's own view of the current video (see VideoPlayer), which the element can't give while something loads. */
  let playerView: PlayerView | null = null;
  const spot = () => playerView?.spot() ?? 0;

  /** Another video from here on: save where the current one was left, and show what's known about the new one. */
  function switchTo(target: string, previewItem: Content | null, at?: number) {
    playerView?.save();
    batch(() => {
      setPreview(previewItem);
      setUrl(target);
      setStartAt(at ?? resumeSpot(watched.at(target), previewItem?.duration));
    });
  }

  let nav: NavBridge | null = null;
  let openedViaPush = false;
  let loadToken = 0;

  // The downloaded copy being played (a blob: URL), released when something else plays.
  let localUrls: string[] = [];
  const releaseLocal = () => { localUrls.forEach((u) => URL.revokeObjectURL(u)); localUrls = []; };

  /** The server has loaded this video too (not yet when a downloaded copy starts): comments and suggestions need that. */
  const [onServer, setOnServer] = createSignal(true);

  /** Plays the copy on this device: no server needed. Details from the server are added when it's reachable. */
  async function loadLocal(token: number, target: string, startOverride?: number): Promise<boolean> {
    const it = offline.get(target);
    if (!it) return false;
    const [file, thumb] = await Promise.all([offline.fileUrl(target), offline.thumbUrl(target)]);
    if (!file) return false;
    if (token !== loadToken) { URL.revokeObjectURL(file.src); if (thumb) URL.revokeObjectURL(thumb); return true; }
    releaseLocal();
    localUrls = [file.src, ...(thumb ? [thumb] : [])];
    const timeout = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
    // Watched with no connection: the server's position is the older one.
    const position = (it.unsaved ? it.position : 0) || await timeout(historyApi.position(it.url), 1500).catch(() => 0) || it.position || 0;
    if (token !== loadToken) return true;
    setOnServer(false);
    setVideo(offline.toDetails(it, thumb));
    const duration = it.duration || 0;
    setStartAt(startOverride ?? resumeSpot(position, duration));
    setSource({ url: file.src, type: file.mime, videoIndex: -1, audioIndex: -1, subtitleIndex: -1 });
    setLoading(false);
    // Online: the description, comments, likes and Up next from the server (playback stays on the downloaded copy).
    details.videoLoad(target).then(({ video: v, superseded }) => {
      if (token === loadToken && v && !superseded) batch(() => { setVideo({ ...v, video: { videoSources: [], audioSources: [] } }); setOnServer(true); });
    }).catch(() => { });
    return true;
  }

  /**
   * Everything needed to play a video. Null when a newer load replaced this one. `like`: keep playing the same quality,
   * audio track and captions as this (recovering); the tracks are looked up again because every load can list others.
   */
  async function resolve(target: string, startOverride: number | undefined, o: DetailsOptions, like?: { video: VideoDetails; source: SourceDescriptor }) {
    const { video: v, superseded, position = 0 } = await askAgain(LOAD_TIMEOUTS, o.signal, (signal) => details.videoLoad(target, { ...o, signal }));
    if (superseded) return null;
    if (!v) throw new Error("This video couldn't be loaded. Its source may need you to sign in (Sources).");
    const duration = v.duration ?? 0;
    // Resume where you left off unless you'd finished it.
    const startAt = startOverride ?? (duration ? resumeSpot(position, duration) : 0);
    // The source may have answered with another address for the same video (shorts): the server goes by that one.
    const loaded = v.url || target;
    const source = async () => {
      let [src, maxHeight] = await Promise.all([
        askAgain(SOURCE_TIMEOUTS, o.signal, (signal) => details.sourceAuto(loaded, { ...o, signal })),
        like ? 0 : targetHeight().catch(() => 0),
      ]);
      const vi0 = src.videoIndex ?? -1;
      // Default quality for this device/connection (Settings → Playback quality).
      let vi = vi0 >= 0 && maxHeight > 0 ? pickVideoIndex(v.video?.videoSources ?? [], vi0, maxHeight) : vi0;
      // Turn captions on automatically if you had them on last time (preferring your language).
      let si = src.subtitleIndex ?? -1;
      const pref = prefs.captions();
      const subs = v.subtitles ?? [];
      let ai = src.audioIndex ?? -1;
      if (like) {
        const old = like.source, had = like.video;
        if (vi0 >= 0) vi = sameVideoIndex(v.video?.videoSources ?? [], had.video?.videoSources?.[old.videoIndex ?? -1], vi0);
        if (ai >= 0) ai = sameAudioIndex(v.video?.audioSources ?? [], had.video?.audioSources?.[old.audioIndex ?? -1], ai);
        si = sameSubtitleIndex(subs, had.subtitles?.[old.subtitleIndex ?? -1]);
      } else if (pref !== "off" && subs.length && si < 0 && vi0 >= 0) {
        si = subs.findIndex((s: any) => s.language && s.language === pref);
        if (si < 0 && pref === "on") si = 0;
      }
      if (vi0 >= 0 && (vi !== vi0 || ai !== (src.audioIndex ?? -1) || si !== (src.subtitleIndex ?? -1))) {
        try { src = await askAgain(SOURCE_TIMEOUTS, o.signal, (signal) => details.sourceProxy(loaded, vi, ai, si, "", { ...o, signal })); } catch { }
      }
      return src;
    };
    return { video: v, startAt, source };
  }

  // ---------- The next video, loaded ahead of time ----------
  // [GrayjayWeb] With the screen off, the phone may cut the app's network as soon as a video ends, so the next one is
  // fetched while the current one still plays (see VideoPlayer, which also preloads its first seconds).
  const [prepared, setPrepared] = createSignal<PreparedVideo | null>(null);
  let preparing: { url: string; startOverride?: number; promise: Promise<void> } | null = null;
  let prepareSkip = { url: "", tries: 0, at: 0 }; // don't keep asking for one that can't be prepared
  function prepare(target: string, startOverride?: number) {
    if (target === url() || offline.has(target)) return;
    const same = (p: { url: string; startOverride?: number } | null) => p?.url === target && p.startOverride === startOverride;
    const p = prepared();
    if (same(preparing) || (p && same(p) && Date.now() - p.at < PREPARED_MAX_AGE)) return;
    if (prepareSkip.url === target && (prepareSkip.tries >= 3 || Date.now() - prepareSkip.at < 10000)) return;
    const skip = (tries: number) => { prepareSkip = { url: target, tries: (prepareSkip.url === target ? prepareSkip.tries : 0) + tries, at: Date.now() }; };
    setPrepared(null);
    const windowId = details.spareWindow();
    const job = { url: target, startOverride, promise: Promise.resolve() };
    preparing = job;
    job.promise = (async () => {
      try {
        const signal = AbortSignal.timeout?.(90000);
        const o = { windowId, preload: true, signal };
        const r = await resolve(target, startOverride, o);
        if (!r || preparing !== job) return;
        if (r.video.isLive) { skip(3); return; } // the live edge moves on: nothing to prepare
        const source = await r.source();
        if (preparing === job) { prepareSkip.url = ""; setPrepared({ url: target, startOverride, video: r.video, startAt: r.startAt, source, windowId, at: Date.now() }); }
      } catch (e) {
        console.warn("prepare next", e);
        skip(1);
      } finally {
        if (preparing === job) preparing = null;
      }
    })();
  }
  async function takePrepared(target: string, startOverride?: number): Promise<PreparedVideo | null> {
    if (preparing?.url === target && preparing.startOverride === startOverride) await preparing.promise;
    const p = prepared();
    if (p?.url !== target || p.startOverride !== startOverride) return null;
    setPrepared(null);
    return Date.now() - p.at < PREPARED_MAX_AGE ? p : null;
  }

  // ---------- Loading, with retries ----------
  /** A load that couldn't reach the server is being retried. */
  const [reconnecting, setReconnecting] = createSignal(false);
  let failedOffline: { url: string; startOverride?: number } | null = null; // gave up on the connection: tried again later
  let wakeRetry: (() => void) | null = null;
  let attempt: { since: number; abort: AbortController } | null = null;

  async function load(target: string, startOverride?: number) {
    const token = ++loadToken;
    attempt?.abort.abort();
    wakeRetry?.();
    failedOffline = null;
    queue.remove(target); // playing something you'd queued takes it off the queue
    const ready = prepared()?.url === target && prepared()!.startOverride === startOverride;
    batch(() => {
      setLoading(true);
      setError(null);
      setReconnecting(false);
      setVideo(null);
      // A prepared video replaces the old one directly, with no moment in between.
      if (!ready) setSource(null);
      setStarted(false);
      setOnServer(true);
    });
    try {
      if (offline.has(target) && await loadLocal(token, target, startOverride)) return;
      if (token !== loadToken) return;
      releaseLocal();
      const p = await takePrepared(target, startOverride);
      if (token !== loadToken) return;
      if (p) {
        details.useWindow(p.windowId);
        batch(() => { setVideo(p.video); setStartAt(p.startAt); setSource(p.source); });
        return;
      }
      if (ready) setSource(null); // it had expired
      let triedPassing = false;
      for (let tries = 0; ; tries++) {
        const abort = new AbortController();
        const mine = attempt = { since: Date.now(), abort };
        const timer = setTimeout(() => abort.abort(), 90000);
        try {
          const r = await resolve(target, startOverride, { signal: abort.signal });
          if (token !== loadToken || !r) return;
          setVideo(r.video);
          setStartAt(r.startAt);
          const src = await r.source();
          if (token !== loadToken) return;
          setSource(src);
          return;
        } catch (e: any) {
          if (token !== loadToken) return;
          if (isPassingError(e) && !triedPassing) {
            triedPassing = true;
            tries--; // doesn't count as a connection problem
            await new Promise((r) => setTimeout(r, 800));
            if (token !== loadToken) return;
            continue;
          }
          if (!isConnectionError(e)) throw e;
          const max = document.visibilityState === "visible" ? LOAD_RETRIES_VISIBLE : LOAD_RETRY_DELAYS.length;
          if (tries >= max) { failedOffline = { url: target, startOverride }; throw new Error("Couldn't reach your server"); }
          setReconnecting(true);
          await new Promise<void>((done) => { wakeRetry = done; setTimeout(done, LOAD_RETRY_DELAYS[tries]); });
          wakeRetry = null;
          if (token !== loadToken) return;
        } finally {
          clearTimeout(timer);
          if (attempt === mine) attempt = null;
        }
      }
    } catch (e: any) {
      if (token !== loadToken) return;
      setError(e?.message ?? "Couldn't load this video");
    } finally {
      if (token === loadToken) { setLoading(false); setReconnecting(false); }
    }
  }
  // Back online or the screen came back on: don't wait for the next try, nor for a request that got stuck meanwhile.
  const tryAgainNow = () => {
    if (!navigator.onLine || document.visibilityState !== "visible") return;
    wakeRetry?.();
    if (attempt && Date.now() - attempt.since > 4000) attempt.abort.abort();
    const f = failedOffline;
    if (f && f.url === url() && error()) load(f.url, f.startOverride);
  };
  addEventListener("online", tryAgainNow);
  document.addEventListener("visibilitychange", tryAgainNow);

  // iOS only lets media start from a user gesture; poking the element synchronously inside the tap "unlocks" it.
  function unlock() {
    const el = videoEl();
    // (Not at the end of a video, which needs no unlocking: it would start over for a moment.)
    // (With nothing loaded, play() only answers once the new video plays: that one mustn't be paused.)
    if (el && el.paused && !el.ended) el.play().then(() => { if (mediaUrl() !== url()) el.pause(); }).catch(() => { });
  }

  return {
    mode, url, preview, video, source, startAt, loading, error, videoEl, setVideoEl, playing, setPlaying, started, setStarted, mediaUrl, setMediaUrl,
    reconnecting, prepared, prepare, onServer,
    /** Where the current video is, or will start once it has loaded (seconds). */
    spot,
    seek: (seconds: number) => playerView?.seek(seconds),
    bindPlayer(view: PlayerView | null) { playerView = view; },
    /** The address the server knows the current video by: usually url(), but a source can answer with another one. */
    serverUrl: () => video()?.url || url(),

    bindNavigation(bridge: NavBridge) { nav = bridge; },

    /** Open a video full screen (adds ?watch= to the URL so Back minimizes it, like native apps). */
    open(target: string, previewItem?: Content, startAt?: number) {
      if (target !== url()) {
        unlock();
        switchTo(target, previewItem ?? null, startAt);
        load(target, startAt);
      } else if (startAt != null) {
        this.seek(startAt); // already here: jump to the handed-over position
      }
      setMode("full");
      openedViaPush = true;
      nav?.setWatchParam(target, false);
    },

    /**
     * Switch to another video without changing full/mini (queue, autoplay, lock-screen "next"). Opens full screen if
     * nothing is playing. Replaces the ?watch= entry rather than stacking history.
     */
    playNow(target: string, previewItem?: Content, startAt?: number) {
      if (mode() === "closed") { this.open(target, previewItem, startAt); return; }
      if (target !== url()) {
        unlock();
        switchTo(target, previewItem ?? null, startAt);
        load(target, startAt);
      } else if (startAt != null) {
        this.seek(startAt);
      }
      if (mode() === "full") nav?.setWatchParam(target, true);
    },

    /** Called when the URL's ?watch= param changes (deep link, back/forward). */
    syncFromUrl(target: string | null) {
      if (target) {
        if (target !== url()) {
          switchTo(target, null);
          load(target);
        }
        setMode("full");
      } else if (mode() === "full") {
        setMode("mini");
      }
    },

    /**
     * Shrink to the mini-player. `then` runs once the URL no longer has ?watch= (e.g. navigate to a channel): going
     * Back is asynchronous, so navigating straight away would be undone by it.
     */
    minimize(then?: () => void) {
      if (mode() !== "full") { then?.(); return; }
      if (openedViaPush) {
        openedViaPush = false;
        if (then) addEventListener("popstate", () => setTimeout(then, 0), { once: true });
        nav?.back();
      } else {
        nav?.setWatchParam(null, true);
        then?.();
      }
      setMode("mini");
    },

    expand() {
      const u = url();
      if (!u) return;
      setMode("full");
      openedViaPush = true;
      nav?.setWatchParam(u, false);
    },

    close() {
      playerView?.save();
      videoEl()?.pause();
      if (mode() === "full") {
        if (openedViaPush) { openedViaPush = false; nav?.back(); } else nav?.setWatchParam(null, true);
      }
      loadToken++;
      attempt?.abort.abort();
      wakeRetry?.();
      failedOffline = null;
      releaseLocal();
      batch(() => {
        setMode("closed");
        setUrl(null);
        setMediaUrl(null);
        setVideo(null);
        setSource(null);
        setLoading(false);
        setReconnecting(false);
        setPreview(null);
      });
      details.videoClose().catch(() => { });
    },

    retry() { const u = url(); if (u) load(u, failedOffline?.url === u ? failedOffline.startOverride : undefined); },

    /**
     * [GrayjayWeb] Playback broke (a dropped connection while the screen was off, stream links that expired):
     * asks the server to load the video again, which gets fresh stream links, then plays the same tracks from `at`.
     * The watch page keeps its details (only the lists of tracks are replaced: they can differ from load to load). Resolves false when another video has started meanwhile; throws when the
     * server can't be reached or the video can't be loaded.
     */
    async refresh(at: number): Promise<boolean> {
      const target = url(), cur = source(), old = video(), token = loadToken;
      if (!target || !cur || !old) return false;
      const r = await resolve(target, at, {}, { video: old, source: cur });
      if (token !== loadToken || !r) return false;
      const src = await r.source();
      if (token !== loadToken) return false;
      batch(() => {
        setVideo({ ...old, video: r.video.video, live: r.video.live, subtitles: r.video.subtitles });
        setStartAt(at);
        setSource(src);
      });
      return true;
    },

    /** True while the downloaded copy plays (quality/audio/caption menus don't apply to it). */
    isLocal: () => !!source()?.url?.startsWith("blob:"),

    /** Switch quality, audio track or captions: asks the server for a new proxied source, keeps position. */
    async selectSource(videoIndex: number, audioIndex: number, subtitleIndex = -1) {
      const u = video()?.url || url(); if (!u) return;
      setStartAt(spot());
      try {
        const src = await details.sourceProxy(u, videoIndex, audioIndex, subtitleIndex);
        setSource(src);
      } catch (e: any) {
        setError(e?.message ?? "Couldn't switch tracks");
      }
    },
  };
}

export const player = createRoot(createPlayerStore);
