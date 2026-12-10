// The server's `(app)/+layout.server.ts` reads this cookie to pre-render with
// the right project; the client writes it on switch / create. A 1-year `Max-Age`
// matches the SvelteKit auth-cookie convention (long enough to feel sticky,
// short enough that abandoned browsers don't hold a tenant pointer indefinitely).

import { browser, dev } from '$app/environment';
import { goto, invalidate } from '$app/navigation';
import { page } from '$app/state';

export const ACTIVE_PROJECT_COOKIE = 'leadace_active_project';

function cookieAttrs(): string {
	const base = 'Path=/; SameSite=Lax';
	const lifetime = `Max-Age=${60 * 60 * 24 * 365}`;
	const secure = dev ? '' : '; Secure';
	return `${base}; ${lifetime}${secure}`;
}

export function rememberActiveProject(id: string): void {
	document.cookie = `${ACTIVE_PROJECT_COOKIE}=${encodeURIComponent(id)}; ${cookieAttrs()}`;
}

// Counted when a switch starts, before the new project's data loads.
let switches = 0;

export function projectSwitches(): number {
	return switches;
}

// The previous project's list query (?page=, ?status=, …) would empty the new one's list.
// Organizations are the tenant's, not a project's: their query stays.
// No input until the switch lands: a press meanwhile would build on the previous
// project's state or cancel the goto.
export async function switchProject(id: string): Promise<void> {
	document.body.inert = true;
	try {
		await setActiveProject(id);
		if (page.url.pathname === '/organizations') return;
		await goto(page.url.pathname, { replaceState: true, keepFocus: true, noScroll: true });
	} finally {
		document.body.inert = false;
	}
}

export async function setActiveProject(id: string | null): Promise<void> {
	if (!browser) return;
	switches += 1;
	if (id) {
		rememberActiveProject(id);
	} else {
		document.cookie = `${ACTIVE_PROJECT_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0${dev ? '' : '; Secure'}`;
	}
	await invalidate('app:active-project');
}
