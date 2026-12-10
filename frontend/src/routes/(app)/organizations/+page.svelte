<script lang="ts">
  import { goto } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import { untrack } from 'svelte';
  import EmptyState from '$lib/components/EmptyState.svelte';
  import Pagination from '$lib/components/Pagination.svelte';
  import type { PageProps } from './$types';
  import { PAGE_SIZE } from '$lib/pagination';

  let { data }: PageProps = $props();

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  // A load of the q this page pushed lags the typing; only a q from elsewhere
  // (back, a link) replaces the box's text.
  const urlQ = $derived(data.q);
  let queryText = $state(untrack(() => urlQ));
  let pushedQ: string | null = null;
  $effect.pre(() => {
    if (urlQ !== pushedQ) queryText = urlQ;
    pushedQ = null;
  });

  // Every navigation carries what the box holds, so a page pressed before the
  // search's timer fires keeps both.
  let pushes = 0;
  async function pushUrl(nextPage: number) {
    if (debounceTimer) clearTimeout(debounceTimer);
    const push = ++pushes;
    const nextQ = queryText.trim();
    pushedQ = nextQ;
    const sp = new URLSearchParams(page.url.searchParams);
    if (nextQ) sp.set('q', nextQ);
    else sp.delete('q');
    if (nextQ === urlQ && nextPage > 1) sp.set('page', String(nextPage));
    else sp.delete('page');
    const qs = sp.toString();
    await goto(qs ? `?${qs}` : '?', { replaceState: true, keepFocus: true, noScroll: true });
    // A project switch's reload drops this load while it runs and keeps the
    // previous URL: the box goes back to what the list shows.
    if (push === pushes && urlQ !== nextQ) {
      pushedQ = null;
      queryText = urlQ;
    }
  }

  function onQueryInput() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      // A navigation away from this page is under way: pushing now would cancel it.
      if (navigating.to && navigating.to.url.pathname !== page.url.pathname) return;
      void pushUrl(1);
    }, 400);
  }

  function onPageChange(n: number) {
    void pushUrl(n);
  }

  $effect(() => () => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });
</script>

<div class="flex items-center justify-between mb-4">
  <h2 class="font-display text-2xl font-semibold tracking-tight text-text">Organizations</h2>
  <span class="text-sm tabular-nums text-text-muted">{data.total} total</span>
</div>

<div class="mb-4">
  <input
    type="text"
    bind:value={queryText}
    oninput={onQueryInput}
    placeholder="Search by name or domain"
    class="field md:w-80"
  />
</div>

{#if data.organizations.length === 0}
  <EmptyState message="No organizations yet. Ask Ace in chat to find or import prospects — their organizations are created automatically." />
{:else}
  <div class="card overflow-hidden">
    <div class="hidden md:grid grid-cols-[1.5fr_1fr_70px_70px_100px] gap-4 border-b border-border px-5 py-2.5 text-xs font-semibold text-text-muted">
      <span>Name</span>
      <span>Domain</span>
      <span class="text-center">Prosp.</span>
      <span class="text-center">Proj.</span>
      <span class="text-right">Updated</span>
    </div>

    <div class="divide-y divide-border">
      {#each data.organizations as o}
        <div>
          <a
            href="/organizations/{o.id}"
            class="hidden md:grid grid-cols-[1.5fr_1fr_70px_70px_100px] gap-4 px-5 py-3 text-sm hover:bg-surface-2 transition-colors focus-visible:-outline-offset-2"
          >
            <span class="text-text truncate">{o.name}</span>
            <span class="text-text-secondary truncate self-center">{o.domain}</span>
            <span class="text-center tabular-nums text-text-secondary self-center">{o.prospectCount}</span>
            <span class="text-center tabular-nums text-text-secondary self-center">{o.projectCount}</span>
            <span class="text-right text-xs tabular-nums text-text-muted self-center">
              {new Date(o.updatedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
            </span>
          </a>

          <a
            href="/organizations/{o.id}"
            class="flex md:hidden flex-col gap-1 px-5 py-3 text-left hover:bg-surface-2 transition-colors focus-visible:-outline-offset-2"
          >
            <p class="text-sm text-text truncate">{o.name}</p>
            <p class="text-xs text-text-muted truncate">{o.domain}</p>
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums text-text-muted">
              <span>{o.prospectCount} prospects</span>
              <span aria-hidden="true">·</span>
              <span>{o.projectCount} projects</span>
              <span aria-hidden="true">·</span>
              <span>{new Date(o.updatedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
            </div>
          </a>
        </div>
      {/each}
    </div>
  </div>
  <Pagination page={data.page} pageSize={PAGE_SIZE} total={data.total} onChange={onPageChange} />
{/if}
