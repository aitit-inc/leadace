import { navigating, page } from '$app/state';

function pendingListUrl(): URL | null {
	const pending = navigating.to?.url;
	return pending && pending.pathname === page.url.pathname ? pending : null;
}

// Built on a pending goto's URL: a press before it lands would otherwise drop its value.
export function pendingListQuery(): URLSearchParams {
	return new URLSearchParams((pendingListUrl() ?? page.url).searchParams);
}

// The pager shown belongs to the list being replaced: its page number would land on the next one.
export function listLoadPending(): boolean {
	return pendingListUrl() !== null;
}
