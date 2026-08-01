# Decision: Supplier Access Model

**Status:** Recommended, pending your approval
**Decides:** How suppliers reach a negotiation, and how buyer organizations are structured

---

## The question behind the question

"Do suppliers get an account?" is really two questions that got tangled:

1. How does the **counterparty** (supplier) reach a negotiation they didn't ask to be in?
2. How do **customers** (buying organizations) structure their own users?

These have different answers because the two parties have opposite incentives. Your customer wants to use the product. The supplier is being asked to participate in a negotiation against their own margin. Every step of friction you put in front of a supplier reduces the chance they engage at all — and a supplier who never replies means your customer got zero value from your product that month.

That asymmetry decides almost everything below.

---

## Part 1 — Supplier access

### Option A: Supplier creates a full account

Supplier receives an invite, signs up, sets a password, verifies email, then enters the negotiation.

**For:** Clean identity. Reusable across negotiations. Audit trail names a real verified person. Enables a future supplier-side product.

**Against:** You are asking someone to create an account on an unknown vendor's platform in order to be negotiated against by a robot. Realistic drop-off is severe. Research on B2B onboarding is consistent here: <cite index="34-1">every extra step between "sign up" and "first successful login" increases the chance of drop-off — password creation, verification emails, resets, MFA prompts, each one adds friction</cite>. Your supplier has less motivation than a trial user, not more. Worse, it creates a support burden your customer bears: their supplier calls *them* about a password reset.

**Verdict:** Rejected. This optimizes for your data model at the direct expense of your customer's outcomes.

### Option B: Tokenized per-negotiation link, no account

Supplier receives an email with a signed, scoped, expiring link. Clicking it opens exactly one negotiation. No password, no signup.

**For:** Near-zero friction — this is the DocuSign, Calendly, and Stripe-invoice pattern, and business users already recognize it. <cite index="36-1">The time-limited and single-use nature of magic links makes them well suited to granting temporary access to external collaborators and guest users without the overhead of creating and managing permanent credentials</cite>. Access is scoped to one negotiation by construction, which makes the tenancy story simple. Revocable by the buyer at any moment.

**Against:** Link forwarding — whoever holds the link holds the access. Email deliverability becomes load-bearing. No durable supplier identity unless you build one.

**Verdict:** This is the base layer.

### Option C: Supplier account required only above a value threshold

Small negotiations use a link; large ones require verified identity.

**For:** Proportionate. Enterprise customers will eventually ask for verified counterparty identity.

**Against:** Two code paths, two support stories, and a threshold you have no data to set. Premature.

**Verdict:** Not now. Revisit when a customer asks.

### Option D: Supplier as a guest user inside the buyer's organization

Model the supplier as a guest member of the customer's org, the Microsoft Entra pattern where <cite index="42-1">a simple invitation and redemption process lets partners use their own credentials to access resources, and the user object is typically set to "guest"</cite>.

**For:** One user model. Familiar to enterprise buyers.

**Against:** It puts the adversary inside the tenant boundary. Every future query must now distinguish "member of org" from "member of org who is negotiating against org." That's a permanent tax on your most safety-critical code path, and one missed check leaks a customer's entire supplier list.

**Verdict:** Rejected. Do not put the counterparty inside the tenant.

### Recommendation

**Option B as the default, with progressive identity.** Concretely:

1. **Invite** — buyer sends the negotiation; supplier gets an email with a signed token link.
2. **First open** — supplier enters a 6-digit code sent to the same address. One extra step, proves the recipient controls the inbox, and defeats casual link forwarding. Session then lasts the negotiation.
3. **Scope** — the token grants access to exactly one negotiation, expires at conclusion plus a fixed window, and is revocable by the buyer.
4. **Identity accrues quietly** — a `supplier_contacts` row is created on first engagement, so the second negotiation with the same vendor recognizes them. The supplier never fills in a profile; it's derived from behaviour.
5. **Accounts stay optional, later** — if suppliers ask for a portal to see their history, that's a signal to build one. Don't build it on speculation.

### One non-obvious constraint

`supplier_contacts` must be **scoped per buyer organization**, not global. If Company A and Company B both negotiate with the same vendor, those are two separate records that never join.

Deduplicating suppliers globally is tempting — cleaner data, aggregate benchmarks. It's also a catastrophe: your customer's supplier list is one of the most commercially sensitive things they own, and a global supplier table is one join away from letting Company A infer who Company B buys from. This constraint costs you almost nothing now and is nearly impossible to retrofit later.

---

## Part 2 — Buyer organizations

Simpler, because the pattern is well established.

**Organization-first, always.** Every user belongs to at least one organization, created at signup. A solo user like your father gets one silently — he sees "Thermopads", never "your organization". When his colleague joins, nothing has to be migrated, because the structure was always there.

The failure mode this avoids is the standard one: ship user-owned resources, then discover that converting an individual account into a team account means rewriting every query you have.

**Roles — three, no more.** Owner (billing, delete org), Admin (invite, manage all negotiations), Member (own negotiations, read others). Resist a permissions matrix until a customer names a case you can't serve.

**Login — email plus password, with magic link as an alternative.** Password-only is a support burden; magic-link-only breaks when email is delayed and there is real evidence users hesitate when it's the only route. Offer both, default to whichever the user used last.

**No SSO yet.** It's the first thing an enterprise buyer asks for and the last thing you should build speculatively. When a deal depends on it, build it then — and charge for it.

---

## What this looks like end to end

**Buyer:** signs up → org created automatically → creates negotiation in the wizard → enters supplier name and email → sends.

**Supplier:** receives an email that reads like it came from the buying company, not from a robot vendor → clicks → enters a 6-digit code → lands directly in the negotiation.

Two clicks and one code. No password, no signup, no app to learn.

**Buyer again:** watches live, can intervene, gets notified at conclusion, downloads the summary.

---

## Honest caveats

There is no configuration of this that is optimal under every future. What there is, is a default that fails gracefully: link-based access degrades to account-based access if you later need it, but account-based access cannot be walked back once suppliers have credentials. Choose the reversible option.

The parts I'd revisit with real data: whether the 6-digit code costs more engagement than it buys in security, and whether suppliers negotiating repeatedly start *wanting* a login. Both are measurable within your first ten customers. Neither is knowable now.
