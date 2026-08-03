# ProcureBot Design System

This is a constraint document, not a gallery. `docs/DESIGN-PRINCIPLES.md` argues
*why*; this file is the checkable list. Every colour, spacing, radius and type
value in the app comes from a token here. If you need a value that isn't in this
file, add it to `apps/web/src/theme.css` in **both** themes first.

The direction, in one line: **this is a financial instrument, not a consumer
app.** Trading terminals and Stripe's dashboard, not a marketing site. Dense,
quiet, numeric.

---

## Tokens

All defined in `apps/web/src/theme.css`. Dark mode is `[data-theme="dark"]` on
`<html>`, set before first paint by an inline script in `index.html` and owned
thereafter by `components/ThemeToggle.jsx`.

### Type

No webfont. Inter, Geist, Poppins and Space Grotesk are banned as primary faces,
and a Google Fonts link for Inter was removed — nothing referenced it.

| Token | Value |
|---|---|
| `--font-sans` | system stack (`-apple-system`, `Segoe UI`, `Roboto`, …) |
| `--font-mono` | `SF Mono`, `Monaco`, `Cascadia Code`, `Consolas` |
| `--font-weight-normal/medium/semibold/bold` | 400 / 500 / 600 / 700 |
| `--line-height-tight` / `--line-height-base` | 1.25 / 1.5 |

`--font-mono` is for **numbers and identifiers only**. Decorative monospace is
banned. Monospace on a price column is functional — it is what makes digits line
up.

Sizes: `--font-size-2xs` 11 · `xs` 12 · `13` 13 · `sm` 14 · `base` 16 · `lg` 18 ·
`xl` 24 · `2xl` 32 · `3xl` 48.

### Spacing

`--spacing-3xs` 2 · `2xs` 4 · `xs` 8 · `sm` 16 · `md` 24 · `lg` 32 · `xl` 48 ·
`2xl` 64.

The 8px base is for page layout. Dense data surfaces use `3xs`/`2xs`, which is
what "density over whitespace" costs in practice.

### Radius

`--radius-xs` 4 · `sm` 8 · `md` 12 · `lg` 16 · `xl` 24 · `full` 9999.

### Colour

One dominant (accent), one semantic set, and greys. Apple system palette. There
is **no purple, indigo or violet anywhere**, and none may be added.

| Group | Tokens |
|---|---|
| Background | `--color-bg-primary`, `-secondary`, `-tertiary`, `-elevated`, `--color-nav-bg` |
| Text | `--color-text-primary`, `-secondary`, `-tertiary` |
| Border | `--color-border`, `--color-border-light` |
| Accent | `--color-accent`, `-hover`, `-light` |
| Success | `--color-success`, `-light` |
| Error | `--color-error`, `-light` |
| Warning | `--color-warning`, `-light` |
| Neutral | `--color-neutral`, `-light` |
| Escalated | `--color-escalate`, `-light` |

`--color-escalate` is deliberately **not** `--color-warning`. Warning already
carries form hints and soft cautions; the one state that must never be mistaken
for a soft caution is the bot having stopped and needing a human.

All 25 colour tokens are defined in both themes. That parity is a rule, not a
coincidence — check it before calling UI work done.

### Elevation and stacking

`--shadow-sm/md/lg/xl` (both themes).
`--z-nav` 100 · `--z-dropdown` 200 · `--z-overlay` 300 · `--z-modal` 400 ·
`--z-toast` 500.

---

## Numbers are the interface

> "Tabular figures, right-aligned, consistent decimal places. A price the user
> can't scan instantly is a failure regardless of how it's styled."

Use `.num` on every price, quantity, basis-point figure and countdown. It sets
`--font-mono`, `font-variant-numeric: tabular-nums` and right alignment.
`.num-empty` is for a missing value, distinguishable from a real zero.
`.num-better` / `.num-worse` tint movement — but the sign is always printed, so
colour is never the only cue.

Money is stored as an integer plus `valueScale` (see `apps/api/db/schema.js`).
Format at the edge; never do arithmetic on a display string.

---

## State

Five live states plus two terminal ones. Each pairs **a shape with a colour** and
always sits beside its text label. Desaturate the page and they still separate.

| State | Class | Shape |
|---|---|---|
| Draft | `.state-draft` | hollow square |
| Awaiting supplier | `.state-awaiting` | dotted ring |
| Live | `.state-live` | filled square |
| Stalled | `.state-stalled` | hollow ring |
| **Escalated** | `.state-escalated` | **triangle** — the only one in the system |
| Concluded | `.state-concluded` | filled circle |
| Walked away | `.state-walked` | bar |

Escalated is the most important state in the product. It must be impossible to
miss and must say exactly what decision it needs.

---

## Component classes

| Class | Use |
|---|---|
| `.card` | Borderless surface. **Do not** add a 1px border. |
| `.btn`, `.btn-primary`, `.btn-secondary` | Buttons |
| `.heading-1/2/3` | Headings |
| `.data-table` | Dense table; opts out of the global transition |
| `.state`, `.state-dot` | Status indicator |
| `.field`, `.field-label`, `.field-control`, `.field-hint`, `.field-error` | Forms |
| `.notice`, `.notice-{error,warning,info,neutral}` | Inline blocks |
| `.empty`, `.empty-line` | Empty states |
| `.skeleton` | Loading placeholder |
| `.num`, `.num-empty` | Numeric cells |

**Do not use `.form-input` / `.form-label`.** They had two conflicting
definitions and are legacy. Use `.field-*`.

Note that the element-level `button` rule in `index.css` makes every bare
`<button>` a 44px accent-filled button. That is right for a primary action and
wrong in a table — reset with `all: unset` or use a class.

---

## Banned outright

Check your output against this list before you finish.

**Colour** — purple/indigo/violet accents; purple-to-blue gradients; any gradient
on text or a large number; a flat palette with no dominant colour.

**Cards** — a 1px grey border on every card; a coloured 3–4px left-border strip
(*the single most reliable tell*); untouched `rounded-2xl shadow-lg p-6`; cards
nested inside cards.

**Type** — Inter/Geist/Poppins/Space Grotesk as the primary face; a lone
serif-italic accent word; all-caps section labels scattered about; decorative
monospace.

**Layout** — exactly three feature cards in a row; a centred hero with a badge
above the H1; a "1 · 2 · 3" numbered step row; a horizontal stat-banner row.

**Copy** — "Everything you need to…", "Built for…", "Powerful features for…";
emoji as section markers.

---

## Before calling UI work done

- [ ] Every value is a token; no new hardcoded hex
- [ ] Checked in **both** themes
- [ ] Numbers use `.num`
- [ ] State is distinguishable in greyscale
- [ ] Loading, empty and error states exist
- [ ] Keyboard focus is visible
- [ ] Re-read the banned list above
