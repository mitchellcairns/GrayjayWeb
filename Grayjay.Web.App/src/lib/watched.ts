// [GrayjayWeb] Where you are in each video, as far as this device knows: what the History list said, then what was
// watched here since. The list shows it at once, and the player can show where a video will resume before it's loaded.
import { createRoot, createSignal } from "solid-js";

export const watched = createRoot(() => {
  const [positions, setPositions] = createSignal<ReadonlyMap<string, number>>(new Map());
  const mine = new Set<string>(); // watched here: newer than a list loaded earlier
  const put = (entries: [string, number][]) => {
    const now = positions();
    const changed = entries.filter(([url, s]) => now.get(url) !== s);
    if (changed.length) setPositions(new Map([...now, ...changed]));
  };
  return {
    at: (url?: string | null) => (url ? positions().get(url) : undefined),
    /** Played here up to this point (seconds). */
    set(url: string, seconds: number) { mine.add(url); put([[url, Math.floor(seconds)]]); },
    /** From the server's History. `fresh`: just loaded, so it already includes what was watched here. */
    learn(entries: [string, number][], fresh = false) {
      if (fresh) mine.clear();
      put(entries.filter(([url]) => !mine.has(url)));
    },
  };
});

/** Where a video resumes: where you left off, or the start if you'd (nearly) finished it. */
export const resumeSpot = (position?: number, duration?: number) =>
  position && (!duration || position < duration - 15) ? position : 0;
