# Design Principles and Onboarding

Two requirements drive this document: account setup must be effortless, and the product must not look machine-generated. They're related — both are decided by constraints written down in advance, not by prompting harder later.

---

## Part 1 — Why AI-built apps look alike, and what actually fixes it

The convergence is structural, not a failure of prompting. Every agent draws on the same pool of Tailwind defaults and shadcn/ui components that dominate their training data, and absent explicit constraints a model picks the statistically safe average rather than committing to a direction. That means no adjective in a prompt saves you — "make it look professional," "make it modern," "make it premium" all resolve to the same median output. What works is a set of rules the agent checks against every time.

You already hold the strongest defence available: **roughly 4,000 lines of hand-written CSS with a working light/dark theme, and a `DESIGN_SYSTEM.md` documenting the intent behind it.** The generic look comes almost entirely from framework defaults. You don't use a framework. Protecting that CSS is worth more than any styling instruction — which is why `apps/web/CLAUDE.md` already forbids replacing it with Tailwind or a component library.

### The tells — banned outright

These are the documented, recognisable markers. Treat each as a rule, not a preference.

**Colour**
- No purple-to-blue gradient. No indigo/violet accent (`bg-indigo-500`, `bg-violet-600` and relatives).
- No gradient applied to text or to a large number "for impact."
- Palette capped: one dominant, one accent, one semantic set (success/warning/danger), and greys. An even, timid palette with no dominant colour reads as generated.

**Cards**
- No 1px grey border on every card. Default to borderless; separate with spacing and background weight.
- No coloured 3–4px left-border strip. This is the single most reliable AI tell.
- No untouched `rounded-2xl shadow-lg p-6` default card.
- No cards nested inside cards.

**Type**
- No Inter, Geist, Poppins, or Space Grotesk as the primary face. All four are the default and all four are forgettable.
- No single serif-italic accent word on an otherwise sans page.
- No all-caps section labels scattered throughout.
- No decorative monospace "for the hacker vibe" — monospace is for numbers and identifiers only, where it is functional.

**Layout**
- No exactly-three feature cards in a row by reflex.
- No centred hero with a badge above the H1.
- No "1 · 2 · 3" numbered step row.
- No horizontal stat-banner row.
- No canned page skeleton: hero → three cards → logo strip → pricing → FAQ → footer.

**Copy**
- No headings of the shape "Everything you need to…", "Built for…", "Powerful features for…", "Simple, fast, reliable…". A useful test: read your H2s aloud in sequence. If they could belong to any SaaS product, rewrite them to name actual product behaviour.
- No emoji as section markers.

### The positive direction

Banning tells produces something inoffensive, not something good. The direction has to come from the domain.

**This is a financial instrument, not a consumer app.** Your users are procurement managers moving real money against real suppliers. The reference points are trading terminals, Stripe's dashboard, and Linear — dense, quiet, information-first — not a marketing site. Specifically:

- **Numbers are the interface.** Tabular figures, right-aligned, consistent decimal places, monospace where columns must align. A price the user can't scan instantly is a failure regardless of how it's styled.
- **Density over whitespace.** A procurement manager comparing six negotiations wants them on one screen. Generous padding reads as "this app has nothing to show you."
- **Restraint signals seriousness.** In this category, visual excitement reads as inexperience. Your buyer is deciding whether to trust software with supplier relationships built over a decade.
- **State must be unmistakable.** Live, waiting, stalled, concluded, escalated — each visually distinct at a glance, never colour alone.
- **Empty states are a first impression.** Every new organization sees an empty negotiation list before anything else.

### Make it enforceable

Harden `docs/DESIGN_SYSTEM.md` into a constraint document: locked tokens (exact hex values, spacing scale, type scale, radii), the banned list above, and the positive direction. Then add to `apps/web/CLAUDE.md`: *read `docs/DESIGN_SYSTEM.md` before any UI work; every colour, spacing, and type value must come from a token.*

Written-down tokens are what turn "professional" from an adjective into something checkable.

---

## Part 2 — Onboarding

### The numbers to build against

Research converges on a narrow band. First value should land in **2–5 minutes**. Flows should be **3–7 core steps** — beyond about twenty steps, completion drops 30–50%. A visible progress checklist lifts completion 20–30%. Collect the minimum to get the user moving and ask for the rest later; only make a field required if the product cannot function without it.

The principle underneath all of it: **value first, effort second.** The strongest onboarding shows what the product does before asking the user to do work.

### The signup flow — four screens

1. **Email + password**, or "email me a link." Nothing else. No company size, no role, no "how did you hear about us."
2. **Company name.** One field. This silently creates the organization. The user sees "Thermopads," never "your organization" or "create a workspace."
3. **Land in the product.** Not a dashboard tour. Not a modal. The product.
4. **Verify email later** — after first value, not before it. Gate invites and sending a real negotiation on verification; don't gate looking around.

Everything else — team invites, billing, LLM key configuration, notification preferences — is deferred to settings and surfaced contextually when the user hits the moment that needs it.

### The first-value problem, and its fix

Your activation moment is watching the bot negotiate well. But the first run asks a procurement manager to point an untested robot at a real supplier they've worked with for years. That's an enormous ask, and it is the single biggest thing standing between signup and value.

**Ship a demo negotiation.** On first login, one pre-built negotiation is already there, against a simulated supplier, running through a realistic exchange with visible concession logic. The user watches the bot anchor, hold, trade payment terms for price, and close — in about ninety seconds, risking nothing.

This is the standard pattern for complex B2B products, and it does three things at once: delivers value inside the 2–5 minute window, demonstrates the negotiation engine that is your actual differentiator, and de-risks the leap to a real supplier. It also gives you a natural place to explain the wizard's fields, since the user has now seen what they control.

### The wizard

The negotiation wizard is where real complexity lives — issues, targets, walk-away points, weights, deadline. Apply progressive disclosure: hold back advanced controls and reveal them as the user gains confidence.

- **Step 1: what you're buying.** Item, quantity, supplier email.
- **Step 2: price.** Target and walk-away. Two numbers.
- **Step 3: everything else, pre-filled with defaults.** Delivery, payment terms, warranty, freight, weights, deadline — every field carries a sensible default, and the whole step is skippable. A user who skips gets a working negotiation.

Advanced weighting and per-issue concession budgets stay collapsed behind "Advanced" until they're wanted.

### Suppliers get no onboarding at all

The supplier receives an email that looks like it came from the buying company, clicks, enters a six-digit code, and is in the negotiation. No account, no tour, no welcome screen, no product explanation. Their entire experience is the negotiation itself.

### Empty and failure states

- **Empty negotiation list** — one clear primary action and a single line naming what happens next. Not an illustration, not a paragraph.
- **Supplier hasn't replied** — say so plainly, with elapsed time and a nudge action. Silence in the UI reads as breakage.
- **Escalated to buyer** — the most important state in the product. It must be impossible to miss, and it must say exactly what the bot needs a decision on.
- **Never show a raw error to anyone.** Especially not to a supplier — that's the 21% failure the audit measured.

### What to measure

Time from signup to first negotiation created. Time to first *real* negotiation sent. Wizard completion rate by step. Percentage of invited suppliers who actually open and reply — that last one is the number that tells you whether the supplier flow works, and no amount of design opinion substitutes for it.
