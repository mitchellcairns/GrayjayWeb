// Server push channel (/ws): pager updates, dialogs, toasts, plugin/subscription changes, remote login browser events.
import { createSignal } from "solid-js";

export interface Packet<T = any> { id?: string; type: string; payload: T }
type Handler = (packet: Packet) => void;

const handlers = new Map<string, Set<Handler>>();
const [connected, setConnected] = createSignal(false);
export { connected };

const OPEN = "gj:open";
/** (Re)connected: right after pairing, on start, and after being away. Changes sent in between were missed: load again. */
export const onConnected = (handler: () => void) => on(OPEN, handler);

let socket: WebSocket | null = null;
let retry = 0;
let started = false;
let pending: string[] = [];

function url() {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}

function connect() {
  const ws = socket = new WebSocket(url());
  ws.addEventListener("open", () => {
    if (ws !== socket) return;
    retry = 0;
    setConnected(true);
    for (const p of pending) socket?.send(p);
    pending = [];
    handlers.get(OPEN)?.forEach((h) => h({ type: OPEN, payload: null }));
  });
  ws.addEventListener("message", (ev) => {
    if (ws !== socket) return;
    let packet: Packet;
    try { packet = JSON.parse(ev.data); } catch { return; }
    handlers.get(packet.type)?.forEach((h) => {
      try { h(packet); } catch (e) { console.error("socket handler", packet.type, e); }
    });
  });
  ws.addEventListener("close", () => {
    if (ws !== socket) return; // replaced after waking up
    setConnected(false);
    socket = null;
    const delay = Math.min(15000, 500 * 2 ** retry++);
    setTimeout(() => { if (document.visibilityState !== "hidden") connect(); else waitVisible(); }, delay);
  });
}

function waitVisible() {
  const onVis = () => {
    if (document.visibilityState === "visible") {
      document.removeEventListener("visibilitychange", onVis);
      if (!socket) connect();
    }
  };
  document.addEventListener("visibilitychange", onVis);
}

/**
 * A phone cuts the connection of an app in the background without telling it: the socket still says it's open, but nothing
 * arrives any more (so Home stayed on its grey placeholders until you refreshed). Start a new one when coming back.
 */
function renewAfterSleep() {
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
    if (!hiddenAt || Date.now() - hiddenAt < 15_000 || !socket) return;
    const old = socket;
    connect();
    old.close();
  });
}

export function startSocket() {
  if (started) return;
  started = true;
  connect();
  renewAfterSleep();
}

export function on<T = any>(type: string, handler: (packet: Packet<T>) => void): () => void {
  if (!handlers.has(type)) handlers.set(type, new Set());
  handlers.get(type)!.add(handler as Handler);
  return () => handlers.get(type)?.delete(handler as Handler);
}

export function send(packet: Packet) {
  const data = JSON.stringify(packet);
  if (socket?.readyState === WebSocket.OPEN) socket.send(data);
  else pending.push(data);
}
