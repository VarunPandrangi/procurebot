# apps/web

React 19 + Vite + React Router 7 + socket.io-client. Plain CSS, no framework.

## Commands

```bash
npm run dev              # vite, port 5173, proxies /api and /socket.io to :5000
npm run build            # outputs to dist/
npm test                 # vitest
```

## Styling

This app has a real design system already — roughly 4,000 lines of hand-written CSS with working light and dark themes. Do not replace it with Tailwind, a component library, or inline styles.

- Design tokens are CSS custom properties in `src/theme.css`. Use them; never hardcode a hex value.
- Component styles sit in a sibling `.css` file, imported by the component.
- Any new color must exist in both themes. Check dark mode before calling UI work done.
- `docs/DESIGN_SYSTEM.md` documents the intent behind the existing choices — read it before adding a new pattern.

## Data and state

- All server calls go through `src/lib/api.js`. No bare `fetch` or `axios` calls in components.
- Auth state comes from the session cookie via a `useAuth` hook. Never read or write tokens in `localStorage` — an XSS then costs a customer their whole account.
- `localStorage` is fine for UI preferences (theme, collapsed panels) and nothing else.
- Env vars are `VITE_*` and read via `import.meta.env`. `process.env` does not exist in this build.

## Components

- New components are `.jsx`.
- `src/pages/` are route-level and may fetch. `src/components/` are presentational and take props — if a component in `components/` is fetching, it belongs in `pages/` or needs a container.
- Every route that shows customer data sits behind the protected-route wrapper. A page that renders before auth resolves will flash another org's cached data.
- Loading, empty, and error states are part of "done", not a follow-up. The negotiation list is empty for every new signup — that empty state is their first impression of the product.

## Real-time

Socket connection is established once at the app level, not per component. Components subscribe to events and must unsubscribe on unmount. A dropped connection needs a visible indicator and automatic retry — a buyer mid-negotiation must never be silently disconnected while the supplier keeps typing.

## Watch for

- The legacy `ApiKeySettings` component stored an LLM API key in the browser. Keys now belong to the organization and live server-side. This component needs rethinking, not porting.
- Legacy pages assume a single implicit user. Anywhere the UI says "your negotiations", it now means "this organization's negotiations", which changes what's shown and who can edit it.
