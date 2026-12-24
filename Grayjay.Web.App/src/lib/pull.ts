import { onCleanup, onMount } from "solid-js";

/**
 * Pull-to-refresh for touch devices (standalone PWAs lose the browser's own pull-to-refresh because we set
 * overscroll-behavior: none). Shows a small indicator under the top bar.
 */
export function usePullToRefresh(refresh: () => Promise<unknown> | void) {
  onMount(() => {
    const indicator = document.createElement("div");
    indicator.className = "ptr";
    indicator.innerHTML = '<div class="spinner"></div>';
    document.body.appendChild(indicator);

    let startY = 0, pulling = false, dist = 0, busy = false;
    const max = 90;
    const onStart = (e: TouchEvent) => {
      if (busy || scrollY > 0 || e.touches.length !== 1 || document.documentElement.style.overflow === "hidden") return;
      // Only pulls that start on the page itself: dragging the mini-player (or anything in the player, a sheet or a
      // dialog) down isn't a pull to refresh.
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".watch, dialog, [data-no-pull]")) return;
      startY = e.touches[0].clientY; pulling = true; dist = 0;
    };
    const onMove = (e: TouchEvent) => {
      if (!pulling) return;
      dist = Math.max(0, e.touches[0].clientY - startY);
      if (dist <= 0) return;
      const d = Math.min(max, dist * 0.5);
      indicator.style.transform = `translate(-50%, ${d}px)`;
      indicator.style.opacity = String(Math.min(1, d / 50));
    };
    const onEnd = async () => {
      if (!pulling) return;
      pulling = false;
      if (dist * 0.5 >= 60) {
        busy = true;
        indicator.classList.add("busy");
        try { navigator.vibrate?.(8); } catch { }
        try { await refresh(); } finally { busy = false; indicator.classList.remove("busy"); }
      }
      indicator.style.transform = ""; indicator.style.opacity = "";
    };
    addEventListener("touchstart", onStart, { passive: true });
    addEventListener("touchmove", onMove, { passive: true });
    addEventListener("touchend", onEnd);
    // The system took the touch over (a call, a gesture): not a pull, and the indicator mustn't stay behind.
    const onCancel = () => { if (!pulling) return; pulling = false; indicator.style.transform = ""; indicator.style.opacity = ""; };
    addEventListener("touchcancel", onCancel);
    onCleanup(() => {
      removeEventListener("touchstart", onStart);
      removeEventListener("touchmove", onMove);
      removeEventListener("touchend", onEnd);
      removeEventListener("touchcancel", onCancel);
      indicator.remove();
    });
  });
}
