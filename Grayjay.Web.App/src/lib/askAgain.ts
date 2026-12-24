/**
 * Asks, and asks again when a request gets stuck: a connection that died while the phone was asleep doesn't fail, it just
 * never answers. `timeouts`: how long each try may take. `dropped`: also ask again when the connection was cut (right
 * after waking up). Only for requests that are safe to repeat.
 */
export async function askAgain<T>(timeouts: number[], outer: AbortSignal | undefined, ask: (signal: AbortSignal) => Promise<T>, dropped = false): Promise<T> {
  for (let i = 0; ; i++) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    outer?.addEventListener("abort", stop);
    if (outer?.aborted) stop();
    let stuck = false;
    const timer = setTimeout(() => { stuck = true; stop(); }, timeouts[i]);
    try {
      return await ask(abort.signal);
    } catch (e) {
      const cut = dropped && e instanceof TypeError; // what fetch throws when there's no connection
      if (!(stuck || cut) || outer?.aborted || i >= timeouts.length - 1) {
        // (Still an "AbortError": the player tells connection problems from others by it.)
        if (stuck && !outer?.aborted) throw Object.assign(new Error("Your server didn't answer. Check your connection and try again."), { name: "AbortError" });
        throw e;
      }
      if (cut && !stuck) await new Promise((r) => setTimeout(r, 700));
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", stop);
    }
  }
}
