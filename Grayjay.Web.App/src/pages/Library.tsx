import { For, Show, createSignal, onMount } from "solid-js";
import { history as historyApi } from "../api";
import { createPager } from "../lib/pager";
import { formatAgo } from "../lib/format";
import ContentCard, { SkeletonCard } from "../components/ContentCard";
import Icon from "../components/Icon";
import PageHeader from "../shell/PageHeader";
import { watchLater } from "../lib/watchLater";
import { toastError } from "../components/Toasts";
import Downloads from "../components/Downloads";
import { offlineMode } from "../lib/offline";
import { watched } from "../lib/watched";

export default function Library() {
  const [query, setQuery] = createSignal("");
  const learn = (fresh: boolean) => (r: any) => { watched.learn((r?.results ?? []).map((h: any) => [h.video?.url, h.position]), fresh); return r; };
  const pager = createPager<any>(
    () => (query() ? historyApi.search(query()).then(learn(false)) : historyApi.load().then(learn(true))),
    () => historyApi.next().then(learn(false)),
  );
  // What you've watched since the list loaded counts too.
  const progress = (h: any) => (h.video?.duration ? (watched.at(h.video.url) ?? h.position) / h.video.duration : 0);
  onMount(() => { if (!offlineMode()) pager.reload(); });

  let t: number | undefined;
  const onSearch = (v: string) => { setQuery(v); clearTimeout(t); t = window.setTimeout(() => pager.reload(), 250); };

  const [allLater, setAllLater] = createSignal(false);
  const later = () => (allLater() ? watchLater.items() : watchLater.items().slice(0, 4));

  return (
    <>
      <PageHeader title="Library" />
      <main class="page">
        <Downloads />
        <Show when={!offlineMode()}>
        <h2 class="section-title">Watch later <span class="faint" style={{ "font-weight": 500, "font-size": "14px" }}>{watchLater.items().length || ""}</span></h2>
        <Show when={watchLater.items().length > 0} fallback={
          <p class="muted" style={{ "font-size": "14px" }}>{watchLater.loaded() ? "Nothing saved. Use ⋮ → Save to Watch later on any video, or Save on the watch page." : ""}</p>
        }>
          <div class="feed-list">
            <For each={later()}>{(v) => (
              <div class="later-row">
                <ContentCard item={v} layout="row" />
                <button class="icon-btn" aria-label={`Remove ${v.name} from Watch later`} onClick={() => watchLater.remove(v.url).catch(toastError)}><Icon name="close" size={18} /></button>
              </div>
            )}</For>
          </div>
          <Show when={watchLater.items().length > 4}>
            <button class="btn small ghost" style={{ "margin-top": "8px" }} onClick={() => setAllLater(!allLater())}>{allLater() ? "Show less" : `Show all ${watchLater.items().length}`}</button>
          </Show>
        </Show>

        <h2 class="section-title">History</h2>
        <input class="field" type="search" placeholder="Search history" value={query()} onInput={(e) => onSearch(e.currentTarget.value)} style={{ "margin-bottom": "14px" }} />
        <div class="feed-list">
          <For each={pager.items()}>
            {(h) => (
              <div>
                <ContentCard item={h.video} layout="row" progress={progress(h)} />
                <div class="faint" style={{ "font-size": "11px", "margin-top": "4px" }}>Watched {formatAgo(h.date)}</div>
              </div>
            )}
          </For>
          <Show when={!pager.loaded() && pager.loading()}><For each={[1, 2, 3, 4]}>{() => <SkeletonCard layout="row" />}</For></Show>
        </div>
        <Show when={pager.loaded() && pager.items().length === 0}>
          <div class="empty"><Icon name="history" /><h3>Nothing watched yet</h3><p>Videos you watch appear here so you can pick up where you left off.</p></div>
        </Show>
        <Show when={pager.hasMore() && pager.loaded()}>
          <button class="btn block" style={{ "margin-top": "16px" }} disabled={pager.loading()} onClick={() => pager.next()}>Load more</button>
        </Show>
        </Show>
      </main>
    </>
  );
}
