---
paths:
  - "frontend/**"
---

# Frontend Architecture (LeadAce Web App)

Standard for `frontend/src/`: SvelteKit 2, Svelte 5 runes, TypeScript strict,
Tailwind v4, Supabase Auth via `@supabase/ssr`, served by a Cloudflare Worker.
SSR with client hydration; not an SPA (`ssr: false` cannot survive the
post-OAuth load → mount race). Read before changing auth or data flow:
`src/hooks.server.ts`, `src/routes/+layout.server.ts`, `src/routes/+layout.ts`,
`src/routes/auth/callback/+server.ts`.

## Core rules

- `hooks.server.ts` owns the session: per request it builds the Supabase
  server client from cookies, fills `event.locals`, and applies the route
  gate by route id, not pathname (`(app)` requires a session; `/login`
  redirects signed-in users to `?next`). No auth gating in a component
  `$effect`.
- Server data lives in the loader's `data`, never in component `$state` or a
  store. Prefer `+page.server.ts`; `+page.ts` only when the data depends on a
  browser-only input. Filter, sort and pagination state lives in the URL:
  the loader parses `url.searchParams` into typed values, and the page
  updates them with
  `goto('?...', { replaceState: true, keepFocus: true, noScroll: true })`.
- Shared loads (projects, plan, active project) live in
  `(app)/+layout.server.ts`; children read them with `await parent()`. A
  project-scoped loader returns an empty shape when there is no project.
  Loaders declare `depends('app:tag')`; pages refresh after a mutation with
  `invalidate('app:tag')`.
- `$lib/api/<resource>.ts` owns endpoint paths, query serialization and
  payload shapes: one typed client per backend resource group, functions
  named after use cases. Callers pass the token to the transport
  (`$lib/api.ts`) explicitly (server: `locals.session.access_token`, client:
  `data.session.access_token`); it never calls `supabase.auth.getSession()`.
  `auth: 'none'` is for public routes where the URL token IS the auth. A 401
  redirects the client to `/login?next=...&reauth=1`; the server throws
  `error(401)`.
- Success payloads are trusted. Error payloads are `unknown`, normalized to
  `{ error, detail }` before throwing; pages catch `ApiError` once and render
  `error.detail || error.message`, never a raw object.
- `$lib/stores/` holds only cross-page state the client owns (`theme.ts`),
  never session or user: `data.session` / `data.user` are authoritative.
- Components live in `$lib/components/`: shared primitives at the top level,
  feature sections in subdirectories. A section of a page with its own state
  and mutations is a feature component; it may call the mutation APIs it
  owns, and route-level effects go through callback props
  (`onChanged={() => invalidate('app:drafts')}`), not an import of a route
  module. Pure helpers are top-level `$lib/*.ts` modules with no fetch, DOM or
  Svelte imports.
- Public config only through `$env/static/public`; never a secret in
  `PUBLIC_*`. No Supabase client is built in `$lib`.
- `$lib/types/<domain>.ts` mirrors the backend's service domains; each type
  names the backend type it mirrors.

## What a page may decide

A page shows what the backend decided. What waits on the person, plan limits,
quota, prices and what an error means are worked out once, on the server; a
second copy in the browser drifts from it.

- A save or a batch that touches several resources is one server call or a
  job, not a loop of requests in the browser: a closed tab leaves it half done.
- A backend constant copied to the frontend exists once and, like a type,
  names its source (`Mirrors backend/…`).
- One thing has one name on every screen. A label shown in more than one
  place comes from one table (`lib/attention-meta.ts`, `lib/types/jobs.ts`).

## Actions

Every action a person triggers ends in a state they can see: done, or failed
with the reason next to the control.

- An action that cannot be taken back is confirmed with `ConfirmDialog`, which
  says what it does. `onconfirm` returns the action's promise, so the dialog
  stays locked until it settles and shows the failure.
- A message's tone lives in a typed field, never guessed from its text.
- While a request runs, its control is disabled and its label says so
  ("Saving…").
- After a write the page waits for the server, then invalidates. Nothing
  outside the chat writes optimistically.

## Data at the edges

- A redirect target or a URL that comes from data passes `isSafeRelativePath`
  or `safeHttpUrl` (`$lib/redirect.ts`) before it reaches `href` or
  `location`. `{@html}` takes only the output of the escaping renderers.
- A best-effort fetch inside a loader rethrows `isHttpError` before
  swallowing anything else: a 401 must reach the error page.
- A detail loader turns 404 and 403 into `null` and the page shows
  `EmptyState`. A public token route returns a typed result instead of
  throwing.
- A form that edits a copy of server data re-seeds the copy when the thing
  it edits changes (another project) and after its own save, not whenever
  `data` is replaced: a reload must not wipe what the person typed
  (`routes/(app)/inquiry-settings/+page.svelte`).

## Testing

Vitest, co-located `src/**/<name>.test.ts`. What is tested is set in
`CLAUDE.md` § Testing.

- Not unit-tested: presentation (the label, icon or wording picked for a
  value), loaders and the `$lib/api/` clients.
- The suite runs plain TypeScript (`vitest.config.ts` has no SvelteKit
  plugin): a module under test, and every module it imports, takes only types
  from `$lib/`, `$app` and `$env`, and no Svelte component.

## Auth flow invariants

- Server-side `getSession()` returns the unverified cookie payload.
  `safeGetSession()` in `hooks.server.ts`, which validates through
  `getUser()`, is the only source to trust.
- Root `+layout.server.ts` returns `{ session, user, cookies }`; root
  `+layout.ts` builds the per-render client from them and declares
  `depends('supabase:auth')`. The root layout mounts the auth listener and
  calls `invalidate('supabase:auth')` when `expires_at` changes.
- `/auth/callback/+server.ts` exchanges the code server-side and
  303-redirects; the hook's `cookies.setAll` has already written the session
  cookies during the exchange. Sign-in asks Google for the account alone; every Gmail, the
  sign-in account's included, is connected through
  `/auth/google-mailbox/callback`, where the API Worker exchanges the code.

## Public routes

The hook does not gate a route outside `(app)`: one that needs a session gates
it in its own server load (`/q/preview`).
`/q/[shortId]` (inquiry landing) must not touch
localStorage/cookies/session APIs — receivers have no account; the URL's
`shortId` is the auth.

## Styling

Dark mode is `.dark` on `<html>`: SSR returns the class-less default, and the
inline script in `src/app.html` reads `localStorage.leadace.theme` before
first paint.
