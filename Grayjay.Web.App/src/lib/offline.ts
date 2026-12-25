// [GrayjayWeb] Downloads kept on this device, so they play with no connection to the server (or no internet at all).
//
// How a download works: the server downloads the video with Grayjay's own downloader and joins video + audio into one
// ordinary file (/web/downloads/*), then this device copies that file into IndexedDB. IndexedDB works on plain-HTTP LAN
// addresses too (the Cache API and OPFS need HTTPS). Playback uses a blob: URL of the stored file.
import { createRoot, createSignal } from "solid-js";
import type { Content, VideoDetails } from "../api";
import { ApiError, get, post, q } from "../api/client";
import { on } from "../api/socket";

export interface ServerDownload {
  url: string;
  state: "queued" | "preparing" | "downloading" | "processing" | "ready" | "error";
  progress: number;
  error?: string;
  name?: string;
  author?: string;
  authorUrl?: string;
  authorThumbnail?: string;
  thumbnail?: string;
  duration: number;
  dateTime?: number;
  height: number;
  audioOnly: boolean;
  size?: number;
}

export interface OfflineItem {
  /** The address the server knows it by. */
  url: string;
  /** Other addresses that mean the same video (the link it was downloaded from, if different). */
  aliases: string[];
  name: string;
  author?: { name?: string; url?: string; thumbnail?: string };
  duration: number;
  dateTime?: number;
  height: number;
  audioOnly: boolean;
  mime: string;
  size: number;
  savedAt: number;
  hasThumb: boolean;
  /** Where you stopped (seconds), kept here too so resuming works offline. */
  position?: number;
  /** The server doesn't know that position yet (watched with no connection). */
  unsaved?: boolean;
}

export type JobPhase = "server" | "device";
export interface Job { url: string; name: string; phase: JobPhase; progress: number; detail?: string; error?: string }

/** Don't wait forever on a connection that went silent. */
const within = (ms: number): AbortSignal | undefined => AbortSignal.timeout?.(ms);

export const downloadsApi = {
  list: () => get<ServerDownload[]>("/web/downloads/List"),
  status: (url: string) => get<ServerDownload>(`/web/downloads/Status?url=${q(url)}`, within(15000)),
  start: (url: string, height: number) => post<ServerDownload>(`/web/downloads/Start?url=${q(url)}&height=${height}`),
  remove: (url: string) => post(`/web/downloads/Remove?url=${q(url)}`),
};

/** This build's script name, e.g. "index-BIxqfKY0". */
const BUILD = document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]')?.src.match(/([\w-]+)\.js/)?.[1] ?? "dev";
/** Writes a download's step to the server's log: what happens on a phone can't be seen from anywhere else. */
const note = (name: string, step: string) => {
  post("/web/downloads/Note", { name, step, build: BUILD }, within(15000)).catch(() => { });
};
/** The browser's own downloader sometimes doesn't answer at all. */
const orAfter = <T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> =>
  Promise.race([p, new Promise<F>((resolve) => setTimeout(() => resolve(fallback), ms))]);

// ---------- IndexedDB ----------

const DB_NAME = "gj-offline";
let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) { reject(new Error("This browser can't store downloads")); return; }
    // v2: "parts" (pieces of a copy in progress, so it resumes after the app closes) and "meta" (downloads in progress).
    // public/bg-fetch-sw.js opens the same database: keep the two in step.
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const name of ["items", "files", "thumbs", "parts", "meta"])
        if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, name === "items" ? { keyPath: "url" } : undefined);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error ?? new Error("Couldn't open this device's download storage")); };
  });
  return dbPromise;
}
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Storage error"));
    tx.onabort = () => reject(tx.error ?? new Error("Not enough storage space on this device"));
  });
}
function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

// ---------- Store ----------

const PENDING_KEY = "gj.offline.pending";
interface Pending { url: string; height: number; name: string }
const readPending = (): Pending[] => { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "[]"); } catch { return []; } };
const writePending = (p: Pending[]) => { try { localStorage.setItem(PENDING_KEY, JSON.stringify(p)); } catch { } };

/** Small enough that a short look at the app gets something saved, even on a slow connection. */
const CHUNK_FLUSH = 2 * 1024 * 1024;
/** Nothing arriving for this long means the connection is dead (a locked phone or a network switch leaves it open but silent). */
const SILENT_MS = 20000;
/** The first answer may take longer: the server may still be joining video and audio. */
const ANSWER_MS = 90000;
/** How long the browser gets to start a background download. While its question is on screen (or was missed) it says nothing at all. */
const BG_START_MS = 15000;
/** A background download with the file ready on the server and no progress for this long is taken over by the app. */
const BG_STALL_MS = 45000;
/** The same for one that hasn't got a single byte (the server may still be joining video and audio). */
const BG_NOTHING_MS = 20000;
/** Chrome on some phones accepts background downloads and then never starts them. After that the app does the copying for a while. */
const BG_STALLED_KEY = "gj.bg.stalledAt", BG_AVOID_MS = 7 * 24 * 3600 * 1000;
const browserStalls = () => { try { return Date.now() - +(localStorage.getItem(BG_STALLED_KEY) ?? 0) < BG_AVOID_MS; } catch { return false; } };
const browserStalled = () => { try { localStorage.setItem(BG_STALLED_KEY, String(Date.now())); } catch { } };
/** How long the browser gets to say what it's downloading. */
const BG_ANSWER_MS = 5000;
const BG_PREFIX = "gj-dl:";

/** A download in progress, kept in IndexedDB (the service worker reads it when a background download finishes). */
interface Meta { url: string; aliases: string[]; name: string; height: number; etag?: string; background?: boolean; /** The browser's downloader didn't manage: the app copies it, also after reopening. */ here?: boolean }

async function getMeta(url: string): Promise<Meta | undefined> {
  const d = await db();
  return request<Meta | undefined>(d.transaction("meta").objectStore("meta").get(url));
}
async function putMeta(m: Meta) {
  const d = await db();
  const tx = d.transaction("meta", "readwrite");
  tx.objectStore("meta").put(m, m.url);
  await done(tx);
}
async function allMeta(): Promise<Meta[]> {
  const d = await db();
  return request<Meta[]>(d.transaction("meta").objectStore("meta").getAll());
}
const partRange = (url: string) => IDBKeyRange.bound(`${url}#`, `${url}#\uffff`);
async function loadParts(url: string): Promise<Blob[]> {
  const d = await db();
  return request<Blob[]>(d.transaction("parts").objectStore("parts").getAll(partRange(url)));
}
async function putPart(url: string, index: number, blob: Blob) {
  const d = await db();
  const tx = d.transaction("parts", "readwrite");
  tx.objectStore("parts").put(blob, `${url}#${String(index).padStart(6, "0")}`);
  await done(tx);
}
async function clearDownloadState(url: string) {
  const d = await db();
  const tx = d.transaction(["parts", "meta"], "readwrite");
  tx.objectStore("parts").delete(partRange(url));
  tx.objectStore("meta").delete(url);
  await done(tx);
}

/** Background Fetch (Chrome, Edge, Brave, Samsung Internet): the browser downloads with the app closed. Needs the service worker. */
async function backgroundFetcher(): Promise<any | null> {
  if (!("BackgroundFetchManager" in window) || !navigator.serviceWorker?.controller) return null;
  try {
    const reg: any = await orAfter(navigator.serviceWorker.getRegistration("/app/"), BG_ANSWER_MS, null);
    return reg?.backgroundFetch ? reg.backgroundFetch : null;
  } catch { return null; }
}

/** What the browser would do now: go ahead ("granted"), ask the user ("prompt") or refuse ("denied"). */
async function permission(name: string): Promise<PermissionState | undefined> {
  try { return (await navigator.permissions.query({ name: name as PermissionName })).state; } catch { return undefined; }
}
/** Browsers that ask the user before keeping an app's storage; the others decide by themselves. */
const asksForStorage = /Firefox\//.test(navigator.userAgent);

export type PermissionKind = "background" | "storage";

/** No answer, or the tunnel/proxy answering for a server that's restarting. */
const isConnectionProblem = (e: any) => e instanceof TypeError || e?.name === "TimeoutError" || (e instanceof ApiError && e.status >= 500 && e.status !== 550);

function createOffline() {
  const [items, setItems] = createSignal<OfflineItem[]>([]);
  const [loaded, setLoaded] = createSignal(false);
  const [jobs, setJobs] = createSignal<Job[]>([]);

  // [GrayjayWeb] The browser may put up a permission question of its own (Chrome: "download multiple files", when a
  // download starts with no tap just before it). It disappears at the next tap, and missing it turns background
  // downloads off for a while. So it never comes out of the blue: the app says what's coming first (see
  // PermissionSheet), and the browser's question follows the tap on Continue.
  const [permissionAsk, setPermissionAsk] = createSignal<PermissionKind | null>(null);
  let asking: Promise<boolean> | null = null, answer: ((ok: boolean) => void) | null = null, agreedAt = 0;
  function explainFirst(kind: PermissionKind): Promise<boolean> {
    if (Date.now() - agreedAt < 60000) return Promise.resolve(true); // several downloads: explained once
    asking ??= new Promise<boolean>((resolve) => { answer = resolve; setPermissionAsk(kind); }).finally(() => { asking = null; });
    return asking;
  }
  function answerPermission(ok: boolean) {
    if (ok) agreedAt = Date.now();
    setPermissionAsk(null);
    answer?.(ok);
    answer = null;
  }
  /** May this download go to the browser's own downloader? `auto`: picked up by the app, nobody asked for it just now. */
  async function mayUseBackground(auto: boolean): Promise<boolean> {
    const state = await permission("background-fetch");
    if (state === "granted" || state === undefined) return true;
    if (state === "denied" || auto) return false;
    return explainFirst("background");
  }
  async function keepStorage(auto: boolean) {
    if (asksForStorage && (await permission("persistent-storage")) === "prompt" && (auto || !(await explainFirst("storage")))) return;
    await navigator.storage?.persist?.();
  }
  const running = new Set<string>();
  const wake = new Map<string, () => void>();

  const byUrl = (url?: string | null) => {
    if (!url) return undefined;
    return items().find((i) => i.url === url || i.aliases.includes(url));
  };
  const job = (url?: string | null) => (url ? jobs().find((j) => j.url === url) : undefined);
  const setJob = (url: string, patch: Partial<Job>) =>
    setJobs((js) => js.map((j) => (j.url === url ? { ...j, ...patch } : j)));
  const dropJob = (url: string) => setJobs((js) => js.filter((j) => j.url !== url));

  async function refresh() {
    try {
      const d = await db();
      const all = await request<OfflineItem[]>(d.transaction("items").objectStore("items").getAll());
      setItems(all.sort((a, b) => b.savedAt - a.savedAt));
    } catch { /* no storage: nothing downloaded */ }
    setLoaded(true);
  }

  // Server progress arrives over the WebSocket; polling covers a missed message (or no socket).
  on("DownloadChanged", () => wake.forEach((w) => w()));
  on("DownloadCompleted", () => wake.forEach((w) => w()));
  const sleep = (url: string, ms: number) => new Promise<void>((resolve) => {
    const t = setTimeout(() => { wake.delete(url); resolve(); }, ms);
    wake.set(url, () => { clearTimeout(t); wake.delete(url); resolve(); });
  });

  /**
   * Copies the server's file here in 2 MB pieces stored as they arrive, so a dropped connection, a locked phone or a
   * closed app carries on from the last piece instead of starting over.
   */
  async function fetchFile(url: string, meta: Meta, onProgress: (received: number, total: number) => void): Promise<{ blob: Blob; mime: string }> {
    const parts: Blob[] = await loadParts(url).catch(() => []);
    let chunks: Uint8Array[] = [], pending = 0, total = 0, mime = "video/mp4";
    let received = parts.reduce((n, b) => n + b.size, 0);
    let etag = meta.etag;
    const restart = async () => { await clearDownloadState(url).catch(() => { }); await putMeta(meta).catch(() => { }); parts.length = 0; chunks = []; pending = 0; received = 0; };
    for (let attempt = 0; ; attempt++) {
      const abort = new AbortController();
      let watchdog = 0;
      const alive = (ms: number) => { clearTimeout(watchdog); watchdog = window.setTimeout(() => abort.abort(), ms); };
      const before = received;
      try {
        alive(ANSWER_MS);
        const res = await fetch(`/web/downloads/File?url=${q(url)}`, {
          credentials: "same-origin", signal: abort.signal,
          // If-Range: if the file changed on the server since, it sends the whole file and this starts over.
          headers: received > 0 ? { Range: `bytes=${received}-`, ...(etag ? { "If-Range": etag } : {}) } : {},
        });
        if (res.status === 416 && received > 0) {
          // Nothing left to send. All pieces are here already (the app closed while putting them together), or they don't
          // belong to this file any more.
          if (+(res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1] ?? -1) === received) {
            const first = await fetch(`/web/downloads/File?url=${q(url)}`, { credentials: "same-origin", headers: { Range: "bytes=0-0" } }).catch(() => null);
            mime = first?.headers.get("content-type")?.split(";")[0] || mime;
            first?.body?.cancel().catch(() => { });
            return { blob: new Blob(parts, { type: mime }), mime };
          }
          await restart();
          continue;
        }
        if (!res.ok) {
          let msg = `Couldn't copy the file (${res.status})`;
          try { const j = await res.json(); msg = j.detail || j.error || j.title || msg; } catch { }
          throw Object.assign(new Error(msg), { fatal: res.status < 500 });
        }
        if (received > 0 && res.status !== 206) await restart(); // can't resume: start over
        mime = res.headers.get("content-type")?.split(";")[0] || mime;
        const newTag = res.headers.get("etag") ?? undefined;
        if (newTag !== etag) { etag = newTag; meta = { ...meta, etag }; await putMeta(meta).catch(() => { }); }
        const range = res.headers.get("content-range")?.match(/\/(\d+)$/);
        total = range ? +range[1] : (+(res.headers.get("content-length") ?? 0) || total);
        const reader = res.body!.getReader();
        for (; ;) {
          alive(SILENT_MS);
          const { done: end, value } = await reader.read();
          clearTimeout(watchdog); // storing a piece may take a while
          if (end) break;
          chunks.push(value); pending += value.byteLength; received += value.byteLength;
          // Hand big pieces to the browser's blob storage (spills to disk) instead of keeping them in memory.
          if (pending >= CHUNK_FLUSH) {
            const piece = new Blob(chunks as BlobPart[]);
            chunks = []; pending = 0;
            await putPart(url, parts.length, piece);
            parts.push(piece);
          }
          onProgress(received, total);
        }
        if (total && received < total) throw new Error("The connection dropped");
        if (chunks.length) { const piece = new Blob(chunks as BlobPart[]); chunks = []; pending = 0; await putPart(url, parts.length, piece); parts.push(piece); }
        return { blob: new Blob(parts, { type: mime }), mime };
      } catch (e: any) {
        // What didn't make it into a stored piece is fetched again.
        chunks = []; pending = 0; received = parts.reduce((n, b) => n + b.size, 0);
        if (received > before) attempt = 0; // it's getting there
        if (e?.fatal || attempt >= 6) throw e?.name === "AbortError" ? new TypeError("The connection dropped") : e;
        await new Promise((r) => setTimeout(r, 1500 * Math.min(attempt + 1, 4)));
      } finally { clearTimeout(watchdog); }
    }
  }

  async function save(url: string, aliases: string[], s: ServerDownload, fallbackName: string, blob: Blob, mime: string) {
    let thumb: Blob | null = null;
    try {
      const r = await fetch(`/web/downloads/Thumbnail?url=${q(url)}`, { credentials: "same-origin" });
      if (r.ok) thumb = await r.blob();
    } catch { }
    const item: OfflineItem = {
      url, aliases,
      name: s.name || fallbackName, duration: s.duration, dateTime: s.dateTime, height: s.height, audioOnly: s.audioOnly,
      author: { name: s.author, url: s.authorUrl, thumbnail: s.authorThumbnail },
      mime, size: blob.size, savedAt: Date.now(), hasThumb: !!thumb,
    };
    const d = await db();
    const tx = d.transaction(["items", "files", "thumbs"], "readwrite");
    tx.objectStore("files").put(blob, url);
    if (thumb) tx.objectStore("thumbs").put(thumb, url);
    tx.objectStore("items").put(item);
    await done(tx);
    await clearDownloadState(url).catch(() => { });
    await refresh();
    return item;
  }

  // Background downloads finishing (the service worker stored the file) or failing.
  type BgResult = { ok: boolean; error?: string; /** Cancelled in the browser's notification. */ aborted?: boolean };
  const bgWaiters = new Map<string, (r: BgResult) => void>();
  navigator.serviceWorker?.addEventListener("message", (e: MessageEvent) => {
    const m = e.data;
    if (m?.type !== "gj-offline") return;
    refresh();
    if (m.event === "saved") dropJob(m.url);
    bgWaiters.get(m.url)?.({ ok: m.event === "saved", error: m.error, aborted: m.event === "aborted" });
  });

  /** When any background download last got further. Chrome does one at a time, so the others are only waiting their turn. */
  let bgMovedAt = 0;
  /** Follows a background download while the app is open: server progress, then the browser's. */
  async function followBackground(url: string, bg: any, leftover: boolean, size?: number): Promise<BgResult> {
    const reg = await orAfter<any, null>(bg.get(BG_PREFIX + url), BG_ANSWER_MS, null);
    if (!reg) return { ok: !!byUrl(url), error: "The background download stopped" };
    // Started earlier, nothing arrived, and no other one is moving: it had its chance, so no more waiting for it.
    let hopeless = leftover && reg.downloaded === 0 && !bgMovedAt;
    let seen = hopeless ? 0 : -1, movedAt = Date.now(), unknown = 0;
    const onProgress = () => {
      if (reg.downloaded > 0) setJob(url, { phase: "device", progress: size ? Math.min(1, reg.downloaded / size) : 0, detail: "Saving to this device (continues if you close the app)" });
      if (reg.result === "failure") bgWaiters.get(url)?.({ ok: false, error: reg.failureReason || "failed", aborted: reg.failureReason === "aborted" });
    };
    reg.addEventListener("progress", onProgress);
    try {
      return await new Promise<BgResult>((resolve) => {
        bgWaiters.set(url, resolve);
        // Server progress while the browser waits for the file (the app may have been reopened mid-way), then whether the
        // browser's copy gets anywhere: it can sit paused, or finish without the app hearing about it.
        (async () => {
          while (bgWaiters.get(url) === resolve) {
            const asked = Date.now();
            let ready = false;
            try {
              const s = await downloadsApi.status(url);
              unknown = 0;
              size = s.size || size;
              ready = s.state === "ready";
              if (!ready) hopeless = false; // it was waiting for the server
              if (reg.downloaded === 0) setJob(url, ready ? { phase: "device", progress: 0, detail: "Waiting for your browser to save it" }
                : { phase: "server", progress: s.progress, detail: s.state === "error" ? "Interrupted on your server; retrying" : "Downloading on your server (continues if you close the app)" });
            } catch (e: any) {
              if (e?.status === 404) unknown++; // the server doesn't have it (any more): the browser would wait for nothing
              else if (reg.downloaded === 0) setJob(url, { detail: "No answer from your server; trying again" });
            }
            onProgress();
            await sleep(url, hopeless ? 200 : 2000);
            await refresh();
            if (byUrl(url)) { resolve({ ok: true }); return; }
            // Not counted: no connection, the server still busy, or the app asleep in between.
            const gone = unknown >= 2;
            if (reg.downloaded > 0 && reg.downloaded !== seen) bgMovedAt = Date.now();
            if (!gone && (!ready || reg.downloaded !== seen || Date.now() - asked > 15000)) { seen = reg.downloaded; movedAt = Date.now(); }
            else if (gone || Date.now() - Math.max(movedAt, bgMovedAt) > (hopeless ? 0 : reg.downloaded === 0 ? BG_NOTHING_MS : BG_STALL_MS)) {
              if (!gone && reg.downloaded === 0) browserStalled();
              resolve({ ok: false, error: gone ? "the server doesn't have it" : `the browser stalled at ${reg.downloaded} bytes` });
              reg.abort().catch(() => { });
              return;
            }
          }
        })();
      });
    } finally {
      bgWaiters.delete(url);
      reg.removeEventListener("progress", onProgress);
    }
  }

  /**
   * Asks the browser to download it. Chrome answers only once its own question is answered: missed, neither this nor any
   * later request ever gets a reply. So it gets a moment, and after that the app does the copying itself.
   */
  let unanswered = false;
  /** One at a time: a tap allows one background download, and asking for several at once brings up Chrome's question unexplained. */
  let turn: Promise<unknown> = Promise.resolve();
  function inTurn(start: () => Promise<boolean>): Promise<boolean> {
    const mine = turn.then(() => !unanswered && start());
    turn = mine.catch(() => { });
    return mine;
  }
  async function startBackground(bg: any, url: string, title: string): Promise<boolean> {
    if (unanswered) return false;
    let late = false, timer = 0;
    const hint = window.setTimeout(() => setJob(url, { detail: "Waiting for your answer to your browser's question" }), 1500);
    const started = bg.fetch(BG_PREFIX + url, [`/web/downloads/File?url=${q(url)}&wait=1`], {
      title, downloadTotal: 0,
      icons: [{ src: "/app/pwa-192x192.png", sizes: "192x192", type: "image/png" }],
    }).then((reg: any) => {
      unanswered = false;
      if (late) reg.abort().catch(() => { }); // the app is already copying it
      return true;
    }, () => { unanswered = false; return false; });
    const gaveUp = new Promise<boolean>((resolve) => { timer = window.setTimeout(() => { late = unanswered = true; resolve(false); }, BG_START_MS); });
    try { return await Promise.race([started, gaveUp]); } finally { clearTimeout(timer); clearTimeout(hint); }
  }

  /** `auto`: picked up by the app, not just asked for. `here`: copy it in the app, the browser's downloader didn't manage. */
  async function run(p: Pending, auto = false, here = false) {
    if (running.has(p.url)) return;
    running.add(p.url);
    let url = p.url;
    try {
      setJobs((js) => [...js.filter((j) => j.url !== p.url), { url: p.url, name: p.name, phase: "server", progress: 0, detail: "Starting" }]);
      let s = await downloadsApi.start(p.url, p.height);
      // The server may know it by another address (e.g. a short link): track it under that one.
      if (s.url && s.url !== url) {
        const from = url; url = s.url;
        setJobs((js) => js.map((j) => (j.url === from ? { ...j, url } : j)));
        writePending(readPending().map((x) => (x.url === from ? { ...x, url } : x)));
      }
      if (s.name) setJob(url, { name: s.name });
      const earlier = await getMeta(url).catch(() => undefined);
      here ||= !!earlier?.here;
      const meta: Meta = { url, aliases: url === p.url ? [] : [p.url], name: s.name || p.name, height: p.height, etag: earlier?.etag, here };

      // The browser's own downloader: carries on with the app closed, then the service worker stores the file.
      const bg = await backgroundFetcher();
      if (browserStalls()) here = meta.here = true;
      if (bg && here) orAfter<any, null>(bg.get(BG_PREFIX + url), BG_ANSWER_MS, null).then((r) => r?.abort()).catch(() => { }); // not both
      const already = !!bg && !here && !!(await orAfter(bg.get(BG_PREFIX + url).catch(() => undefined), BG_ANSWER_MS, undefined));
      const stayOpen = " (keep the app open)";
      note(meta.name, `${auto ? "picked up" : "asked for"}: server ${s.state}; ${here ? "copying in the app" : already ? "the browser has it" : bg ? `browser permission ${await permission("background-fetch")}` : "no background downloads"}`);
      if (bg && !here) {
        try {
          if (!already && !(await inTurn(async () => {
            if (!(await mayUseBackground(auto))) return false;
            await putMeta({ ...meta, background: true });
            return startBackground(bg, url, meta.name);
          }))) throw new Error(unanswered ? "the browser didn't answer" : "not allowed"); // carry on here
          writePending(readPending().filter((x) => x.url !== p.url && x.url !== url)); // the browser owns it now
          setJob(url, { detail: "Downloading on your server (continues if you close the app)" });
          const r = await followBackground(url, bg, already, s.size);
          if (r.ok) { note(meta.name, "saved by the browser"); dropJob(url); return byUrl(url); }
          if (r.aborted) { note(meta.name, "cancelled in the browser"); dropJob(url); await clearDownloadState(url).catch(() => { }); return undefined; }
          throw new Error(r.error);
        } catch (e: any) {
          // Didn't work in the background: carry on here while the app is open, also after reopening it.
          note(meta.name, `copying in the app: ${e?.message ?? e}`);
          meta.here = true;
          await putMeta(meta).catch(() => { });
          writePending([...readPending().filter((x) => x.url !== p.url && x.url !== url), { ...p, url }]);
          s = await downloadsApi.start(url, p.height).catch(() => s); // (its state now; starts it if the server lost it)
        }
      }

      let retries = 0;
      while (s.state !== "ready") {
        if (s.state === "error") {
          // Sources sometimes drop the connection mid-download: try again a couple of times before giving up.
          if (retries >= 2) throw new Error(s.error || "The server couldn't download it");
          retries++;
          setJob(url, { phase: "server", progress: 0, detail: `The download was interrupted; trying again (${retries} of 2)` });
          await new Promise((r) => setTimeout(r, 3000 * retries));
          s = await downloadsApi.start(url, p.height);
          continue;
        }
        setJob(url, {
          phase: "server", progress: s.progress,
          detail: s.state === "downloading" ? `Downloading on your server${stayOpen}` : s.state === "processing" ? "Finishing on your server" : "Waiting on your server",
        });
        await sleep(url, 1500);
        // One missed answer (screen locked, Wi-Fi to mobile, server restarting) doesn't stop the download.
        for (let misses = 0; ; misses++) {
          try { s = await downloadsApi.status(url); break; }
          catch (e) { if (!isConnectionProblem(e) || misses >= 10) throw e; await sleep(url, 3000); }
        }
      }

      if (navigator.storage?.estimate && s.size) {
        const { quota = 0, usage = 0 } = await navigator.storage.estimate();
        if (quota && s.size > quota - usage) throw Object.assign(new Error("Not enough storage space on this device"), { keepServer: true });
      }
      keepStorage(auto).catch(() => { });

      setJob(url, { phase: "device", progress: 0, detail: `Saving to this device${stayOpen}` });
      const stored = (await getMeta(url).catch(() => undefined)) ?? meta;
      if (!stored.etag) await putMeta(meta).catch(() => { });
      const { blob, mime } = await fetchFile(url, { ...meta, etag: stored.etag }, (rec, tot) => setJob(url, { progress: tot ? rec / tot : 0 }));
      const item = await save(url, meta.aliases, s, p.name, blob, mime);
      writePending(readPending().filter((x) => x.url !== p.url && x.url !== url));
      dropJob(url);
      note(meta.name, `saved by the app (${blob.size} bytes)`);
      return item;
    } catch (e: any) {
      // No connection (fetch itself failed): the server carries on, so pick it up again next time the app opens.
      const network = isConnectionProblem(e);
      if (!network) writePending(readPending().filter((x) => x.url !== p.url && x.url !== url));
      note(p.name, `stopped: ${e?.name ?? ""} ${e?.message ?? e}`);
      setJob(url, { error: network ? "Lost the connection to your server. It carries on; this continues when it's back." : e?.message ?? "Download failed" });
      throw e;
    } finally {
      running.delete(p.url);
      running.delete(url);
    }
  }

  let resuming = false;
  /** Downloads this device still wants (run ignores the ones already going). */
  const resumePending = () => { for (const p of readPending()) if (!byUrl(p.url)) run(p, true).catch(() => { }); };

  return {
    items, loaded, jobs, job, permissionAsk, answerPermission,
    /** The downloaded copy of this video, if there is one. */
    get: byUrl,
    has: (url?: string | null) => !!byUrl(url),
    busy: (url?: string | null) => { const j = job(url); return !!j && !j.error; },

    /** Loads what's stored on this device (works with no server). */
    init: () => refresh(),

    /** Downloads that were still going when the app closed (the server kept going): pick them up. Needs the server. */
    async resume() {
      await refresh();
      resumePending();
      if (!resuming) {
        resuming = true;
        addEventListener("online", resumePending);
        document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") resumePending(); });
      }
      // Background downloads started earlier: show them while they finish (or say if one stopped).
      try {
        const bg = await backgroundFetcher();
        const ids: string[] | null = bg ? await orAfter<string[], null>(bg.getIds(), BG_ANSWER_MS, null) : [];
        const active = new Set<string>((ids ?? []).filter((id: string) => id.startsWith(BG_PREFIX)).map((id: string) => id.slice(BG_PREFIX.length)));
        for (const id of active) if ((await orAfter<any, null>(bg.get(BG_PREFIX + id), BG_ANSWER_MS, null))?.downloaded > 0) bgMovedAt = Date.now();
        for (const m of await allMeta()) {
          if (!m.background || byUrl(m.url) || running.has(m.url)) continue;
          const takeOver = (why: string) => { // carry on here while the app is open
            const p: Pending = { url: m.url, height: m.height, name: m.name };
            note(m.name, `copying in the app: ${why}`);
            writePending([...readPending().filter((x) => x.url !== p.url), p]);
            run(p, true, true).catch(() => { });
          };
          if (active.has(m.url)) {
            setJobs((js) => [...js.filter((j) => j.url !== m.url), { url: m.url, name: m.name, phase: "server", progress: 0, detail: "Continuing in the background" }]);
            running.add(m.url);
            note(m.name, "reopened: the browser has it");
            followBackground(m.url, bg, true).catch((e): BgResult => ({ ok: false, error: String(e?.message ?? e) })).then((r) => {
              running.delete(m.url);
              if (r.ok) dropJob(m.url);
              else if (r.aborted) { dropJob(m.url); clearDownloadState(m.url).catch(() => { }); }
              else takeOver(r.error ?? "it stopped");
            });
          } else if (!ids) takeOver("the browser didn't answer");
          else {
            note(m.name, "reopened: the browser no longer has it");
            setJobs((js) => [...js.filter((j) => j.url !== m.url), { url: m.url, name: m.name, phase: "device", progress: 0, error: "The download stopped. Retry to continue." }]);
          }
        }
      } catch { }
    },

    /** Download a video to this device (the server downloads it first). Resolves once it's stored here. */
    download(content: Pick<Content, "url" | "name">, height: number) {
      const p: Pending = { url: content.url, height, name: content.name };
      writePending([...readPending().filter((x) => x.url !== p.url), p]);
      return run(p);
    },

    /** Something already downloaded on the server (e.g. from another device): copy it here. */
    copyFromServer(s: ServerDownload) {
      return this.download({ url: s.url, name: s.name ?? "" }, s.height || 720);
    },

    dismiss(url: string) { dropJob(url); clearDownloadState(url).catch(() => { }); },

    /** Try a stopped download again: carries on from what was already saved. */
    retry(url: string, name: string) {
      dropJob(url);
      return getMeta(url).catch(() => undefined).then((m) => this.download({ url, name: m?.name ?? name }, m?.height ?? 720));
    },

    async remove(url: string, alsoServer = true) {
      const it = byUrl(url);
      const key = it?.url ?? url;
      const d = await db();
      const tx = d.transaction(["items", "files", "thumbs"], "readwrite");
      tx.objectStore("items").delete(key);
      tx.objectStore("files").delete(key);
      tx.objectStore("thumbs").delete(key);
      await done(tx);
      await clearDownloadState(key).catch(() => { });
      try { await (await (await backgroundFetcher())?.get(BG_PREFIX + key))?.abort(); } catch { }
      dropJob(key);
      await refresh();
      if (alsoServer) await downloadsApi.remove(key).catch(() => { });
    },

    /** A playable blob: URL for the stored file. Revoke it when done. */
    async fileUrl(url: string): Promise<{ src: string; mime: string } | null> {
      const it = byUrl(url);
      if (!it) return null;
      const d = await db();
      const blob = await request<Blob | undefined>(d.transaction("files").objectStore("files").get(it.url));
      if (!blob) return null;
      return { src: URL.createObjectURL(blob), mime: it.mime || blob.type || "video/mp4" };
    },

    async thumbUrl(url: string): Promise<string | undefined> {
      const it = byUrl(url);
      if (!it?.hasThumb) return undefined;
      try {
        const d = await db();
        const blob = await request<Blob | undefined>(d.transaction("thumbs").objectStore("thumbs").get(it.url));
        return blob ? URL.createObjectURL(blob) : undefined;
      } catch { return undefined; }
    },

    async setPosition(url: string, seconds: number, unsaved: boolean) {
      const it = byUrl(url);
      const position = Math.floor(seconds);
      if (!it || !isFinite(seconds) || (it.position === position && !!it.unsaved === unsaved)) return;
      try {
        const d = await db();
        const tx = d.transaction("items", "readwrite");
        tx.objectStore("items").put({ ...it, position, unsaved });
        await done(tx);
        setItems((all) => all.map((x) => (x.url === it.url ? { ...x, position, unsaved } : x)));
      } catch { }
    },

    async usage(): Promise<{ used: number; quota?: number }> {
      const used = items().reduce((n, i) => n + (i.size || 0), 0);
      try { const e = await navigator.storage?.estimate?.(); return { used, quota: e?.quota }; } catch { return { used }; }
    },

    /** Enough of the details for the player to show and play the downloaded copy without the server. */
    toDetails(it: OfflineItem, thumb?: string): VideoDetails {
      return {
        contentType: 1,
        id: { platform: "Downloaded" },
        name: it.name,
        url: it.url,
        author: it.author?.name ? { id: { platform: "" }, name: it.author.name, url: it.author.url ?? "", thumbnail: it.author.thumbnail } : undefined,
        dateTime: it.dateTime,
        duration: it.duration,
        thumbnails: thumb ? { sources: [{ url: thumb, quality: 720 }] } : { sources: [] },
        description: "",
        video: { videoSources: [], audioSources: [] },
      } as VideoDetails;
    },

    /** As a card for lists (thumbnail from this device, so it shows offline). */
    toContent(it: OfflineItem, thumb?: string): Content {
      return {
        contentType: 1, id: { platform: "Downloaded" }, name: it.name, url: it.url, duration: it.duration, dateTime: it.dateTime,
        author: it.author?.name ? { id: { platform: "" }, name: it.author.name, url: it.author.url ?? "", thumbnail: it.author.thumbnail } : undefined,
        thumbnails: thumb ? { sources: [{ url: thumb, quality: 720 }] } : undefined,
      };
    },
  };
}

export const offline = createRoot(createOffline);

/** Quality choices for downloads (maximum height; 0 = audio only). Remembered per device. */
export const DOWNLOAD_QUALITIES = [
  { height: 1080, label: "1080p", sub: "Best picture, biggest file" },
  { height: 720, label: "720p", sub: "Good on phones · about 300–500 MB an hour" },
  { height: 480, label: "480p", sub: "Smaller · about 150–250 MB an hour" },
  { height: 360, label: "360p", sub: "Smallest video" },
  { height: 0, label: "Audio only", sub: "Podcasts and music · about 60 MB an hour" },
] as const;

/** The server can't be reached and the app was opened to watch downloads only. */
export const [offlineMode, setOfflineMode] = createRoot(() => createSignal(false));

export function formatBytes(n?: number): string {
  if (!n) return "0 MB";
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1e6))} MB`;
}
