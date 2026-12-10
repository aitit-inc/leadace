<script lang="ts">
  import { goto } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import { untrack } from 'svelte';
  import {
    sendPreviewChatMessage,
    type InquiryChatTurn,
    type InquiryLandingPayload,
  } from '$lib/api/inquiry';
  import { browserLocale } from '$lib/browser-locale';
  import InquiryLandingView from '$lib/components/inquiry/InquiryLandingView.svelte';
  import Logo from '$lib/components/Logo.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let landing = $derived<InquiryLandingPayload | null>(
    data.result.state === 'ready' ? data.result.landing : null,
  );
  let token = $derived(data.session?.access_token);

  let filterQ = $derived(data.q ?? '');
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  // A load of the q this page pushed lags the typing; only a q from elsewhere
  // (back, a link) replaces the box's text.
  let queryText = $state(untrack(() => filterQ));
  let pushedQ: string | null = null;
  $effect.pre(() => {
    if (filterQ !== pushedQ) queryText = filterQ;
    pushedQ = null;
  });

  // Every navigation carries what the box holds, so a prospect picked before
  // the search's timer fires keeps both.
  function updateUrl(prospect?: string) {
    if (debounceTimer) clearTimeout(debounceTimer);
    const q = queryText.trim();
    pushedQ = q;
    const sp = new URLSearchParams(page.url.searchParams);
    if (prospect !== undefined) {
      if (prospect) sp.set('prospect', prospect);
      else sp.delete('prospect');
    }
    if (q) sp.set('q', q);
    else sp.delete('q');
    void goto(`?${sp}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function onProspectChange(e: Event & { currentTarget: HTMLSelectElement }) {
    updateUrl(e.currentTarget.value);
  }

  function onQueryInput() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      // A navigation away from this page is under way: pushing now would cancel it.
      if (navigating.to && navigating.to.url.pathname !== page.url.pathname) return;
      updateUrl();
    }, 200);
  }

  $effect(() => () => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });

  function previewChatHandler(message: string, history: InquiryChatTurn[]) {
    if (!data.projectId) return Promise.reject(new Error('No project'));
    return sendPreviewChatMessage(
      data.projectId,
      data.selectedProspectId,
      history,
      message,
      browserLocale(),
      fetch,
      token,
    );
  }
</script>

<svelte:head>
  <title>Inquiry preview · LeadAce</title>
  <meta name="robots" content="noindex" />
</svelte:head>

{#if data.result.state === 'invalid'}
  <div class="min-h-screen bg-page">
    <div class="mx-auto max-w-2xl px-6 py-10">
      <a href="/" class="inline-flex items-center gap-2 text-text hover:text-text-secondary">
        <Logo size={22} class="text-accent" />
        <span class="font-display text-lg font-semibold tracking-tight">LeadAce</span>
      </a>
      <h1 class="mt-10 font-display text-3xl font-semibold tracking-tight text-text">Preview unavailable</h1>
      <p class="mt-3 text-base leading-relaxed text-text-secondary">{data.result.message}</p>
    </div>
  </div>
{:else if landing}
  {#if data.prospects.length > 0 || filterQ}
    <div class="border-b border-border bg-surface px-4 py-2">
      <div class="mx-auto flex max-w-2xl items-center gap-2 text-sm text-text-secondary">
        <label for="preview-prospect" class="shrink-0 font-medium text-text">Preview as</label>
        <input
          type="text"
          bind:value={queryText}
          oninput={onQueryInput}
          placeholder="Search…"
          aria-label="Search prospects"
          class="field w-28 shrink-0"
        />
        <select
          id="preview-prospect"
          value={data.selectedProspectId === null ? '' : String(data.selectedProspectId)}
          onchange={onProspectChange}
          class="field min-w-0 flex-1"
        >
          <option value="">Generic recipient (no prospect)</option>
          {#each data.prospects as p (p.prospectId)}
            <option value={String(p.prospectId)}>
              {p.contactName ?? '-'} · {p.organizationName}
            </option>
          {/each}
        </select>
      </div>
    </div>
  {/if}
  <!-- Re-mount on prospect switch so the chat resets (no carry-over history). -->
  {#key data.selectedProspectId}
    <InquiryLandingView {landing} mode="preview" onSendChat={previewChatHandler} />
  {/key}
{/if}
