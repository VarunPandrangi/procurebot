// apps/web/src/pages/WizardPage.jsx
//
// Three steps with progressive disclosure, per docs/DESIGN-PRINCIPLES.md:
//   1. Item, quantity, supplier email
//   2. Target and walk-away price
//   3. Everything else, pre-filled, entirely skippable
//
// Defaults are imported from @procurebot/shared rather than repeated
// here — negotiation-defaults.js's own header explains why: "the web
// wizard has to show the same numbers it is about to silently accept on
// the buyer's behalf. A default the user cannot see... is a surprise
// waiting to happen."
//
// Submission creates the negotiation as a DRAFT plus its issue(s) and
// stops there — sending is a separate, explicit action
// (negotiations.send) gated on a verified email, made from the
// negotiation detail page, not implied by finishing the wizard.

import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  DEFAULT_DEADLINE_DAYS, DEFAULT_PLANNED_ROUNDS, DEFAULT_POLICY_PROFILE,
  DEFAULT_CURRENCY, POLICY_PROFILES,
} from '@procurebot/shared';
import { negotiations as negotiationsApi, issues as issuesApi } from '../lib/api.js';
import { useToast } from '../components/Toast.jsx';
import AssemblyStage from '../components/AssemblyStage.jsx';
import './wizard.css';

const PRICE_SCALE = 2; // hundredths — this app's currencies are all 2-decimal in practice

const STEPS = [
  { key: 'item', label: 'Item' },
  { key: 'price', label: 'Price' },
  { key: 'details', label: 'Details' },
];

/** "108.75" -> 10875. Rejects anything that isn't a plain decimal. */
function parseDecimalToScaled(text, scale) {
  const trimmed = String(text ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
  const [whole, frac = ''] = trimmed.split('.');
  const paddedFrac = (frac + '0'.repeat(scale)).slice(0, scale);
  const sign = whole.startsWith('-') ? -1 : 1;
  return sign * (Math.abs(Number(whole)) * 10 ** scale + Number(paddedFrac || 0));
}

const EXTRA_ISSUE_TEMPLATES = {
  payment_days: { label: 'Payment terms (days)', direction: 'higher_is_better', valueKind: 'duration_days', unitCode: 'day' },
  delivery_days: { label: 'Delivery time (days)', direction: 'lower_is_better', valueKind: 'duration_days', unitCode: 'day' },
};

export default function WizardPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  // Step 1
  const [itemName, setItemName] = useState('');
  const [quantity, setQuantity] = useState('');
  const [supplierEmail, setSupplierEmail] = useState('');

  // Step 2
  const [currency, setCurrency] = useState(DEFAULT_CURRENCY);
  const [targetPrice, setTargetPrice] = useState('');
  const [walkAwayPrice, setWalkAwayPrice] = useState('');

  // Step 3
  const [supplierCompanyName, setSupplierCompanyName] = useState('');
  const [supplierRepresentativeName, setSupplierRepresentativeName] = useState('');
  const [itemDescription, setItemDescription] = useState('');
  const [deadlineDays, setDeadlineDays] = useState(DEFAULT_DEADLINE_DAYS);
  const [plannedRounds, setPlannedRounds] = useState(DEFAULT_PLANNED_ROUNDS);
  const [policyProfile, setPolicyProfile] = useState(DEFAULT_POLICY_PROFILE);

  // Advanced
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [priceWeightBp, setPriceWeightBp] = useState(10000);
  const [extraIssues, setExtraIssues] = useState([]); // { templateKey, target, walkAway, weightBp }

  const targetScaled = useMemo(() => parseDecimalToScaled(targetPrice, PRICE_SCALE), [targetPrice]);
  const walkAwayScaled = useMemo(() => parseDecimalToScaled(walkAwayPrice, PRICE_SCALE), [walkAwayPrice]);

  // Room between target and walk-away, as a percentage of target — the
  // number the copy below is built around. Direction is always
  // lower_is_better for price, so walk-away sits ABOVE target.
  const roomBp = useMemo(() => {
    if (targetScaled === null || walkAwayScaled === null || targetScaled === 0) return null;
    return Math.round(((walkAwayScaled - targetScaled) / targetScaled) * 10000);
  }, [targetScaled, walkAwayScaled]);

  function canLeaveStep1() {
    return itemName.trim().length > 0 && /\S+@\S+\.\S+/.test(supplierEmail.trim());
  }
  function canLeaveStep2() {
    return targetScaled !== null && walkAwayScaled !== null && walkAwayScaled >= targetScaled;
  }

  function addExtraIssue(templateKey) {
    if (extraIssues.some((i) => i.templateKey === templateKey)) return;
    setExtraIssues((prev) => [...prev, { templateKey, target: '', walkAway: '', weightBp: 3000 }]);
  }
  function removeExtraIssue(templateKey) {
    setExtraIssues((prev) => prev.filter((i) => i.templateKey !== templateKey));
  }
  function updateExtraIssue(templateKey, patch) {
    setExtraIssues((prev) => prev.map((i) => (i.templateKey === templateKey ? { ...i, ...patch } : i)));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);

    if (!canLeaveStep1() || !canLeaveStep2()) {
      setError('Item, supplier email, target and walk-away price are all required.');
      return;
    }

    setSubmitting(true);
    try {
      const deadlineAt = new Date(Date.now() + Number(deadlineDays) * 24 * 60 * 60 * 1000).toISOString();
      const description = quantity.trim()
        ? `Quantity: ${quantity.trim()}${itemDescription.trim() ? `\n\n${itemDescription.trim()}` : ''}`
        : itemDescription.trim() || undefined;

      const negotiation = await negotiationsApi.create({
        name: itemName.trim(),
        itemName: itemName.trim(),
        itemDescription: description,
        supplierEmail: supplierEmail.trim(),
        supplierCompanyName: supplierCompanyName.trim() || undefined,
        supplierRepresentativeName: supplierRepresentativeName.trim() || undefined,
        currency,
        deadlineAt,
        plannedRounds: Number(plannedRounds),
        policyProfile,
      });

      await issuesApi.create(negotiation.id, {
        issueKey: 'unit_price',
        valueKind: 'money',
        direction: 'lower_is_better',
        currency,
        valueScale: PRICE_SCALE,
        targetValue: targetScaled,
        walkAwayValue: walkAwayScaled,
        weightBp: Number(priceWeightBp),
        concessionBudget: walkAwayScaled - targetScaled,
      });

      for (const extra of extraIssues) {
        const t = EXTRA_ISSUE_TEMPLATES[extra.templateKey];
        const targetV = Number(extra.target);
        const walkV = Number(extra.walkAway);
        if (!Number.isFinite(targetV) || !Number.isFinite(walkV)) continue;
        await issuesApi.create(negotiation.id, {
          issueKey: extra.templateKey,
          valueKind: t.valueKind,
          direction: t.direction,
          unitCode: t.unitCode,
          valueScale: 0,
          targetValue: targetV,
          walkAwayValue: walkV,
          weightBp: Number(extra.weightBp),
          concessionBudget: Math.abs(walkV - targetV),
        });
      }

      toast.success('Negotiation created as a draft.');
      navigate(`/negotiations/${negotiation.id}`);
    } catch (err) {
      setError(err.message ?? 'Could not create this negotiation.');
    } finally {
      setSubmitting(false);
    }
  }

  const roomWarning = roomBp !== null && (
    roomBp < 200
      ? 'Almost no room to negotiate — the bot will hold firm and may stall quickly.'
      : roomBp > 2500
        ? 'A wide floor — the bot may concede a long way before it stops.'
        : null
  );

  return (
    <section className="wiz-shell" aria-labelledby="wizard-title">
      <aside className="wiz-overview">
        <h1 id="wizard-title">New <span>negotiation</span></h1>
        <p>Set the item, supplier, and buying terms. You can review the draft before sending an invitation.</p>
        <AssemblyStage step={step} />
      </aside>
      <div className="wiz-content">
      <div className="wiz-steps" aria-label="Negotiation setup">
        {STEPS.map((s, i) => (
          <button
            key={s.key}
            type="button"
            className={`wiz-step-btn${i === step ? ' current' : ''}${i < step ? ' done' : ''}`}
            aria-current={i === step ? 'step' : undefined}
            disabled={i > step && !(i === 1 ? canLeaveStep1() : i === 2 ? canLeaveStep1() && canLeaveStep2() : false)}
            onClick={() => setStep(i)}
          >
            {s.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="notice notice-error" style={{ marginBottom: 'var(--spacing-md)' }}>
          <div className="notice-body">{error}</div>
        </div>
      )}

      <form onSubmit={handleSubmit}>
        {step === 0 && (
          <div>
            <h2 className="wiz-title">What are you buying?</h2>

            <div className="field">
              <label className="field-label" htmlFor="itemName">Item</label>
              <input id="itemName" className="field-control" required value={itemName} onChange={(e) => setItemName(e.target.value)} placeholder="1.5 Ton Inverter AC" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="quantity">Quantity</label>
              <input id="quantity" className="field-control" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="500 units" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="supplierEmail">Supplier email</label>
              <input id="supplierEmail" className="field-control" type="email" required value={supplierEmail} onChange={(e) => setSupplierEmail(e.target.value)} placeholder="sales@supplier.com" />
              <span className="field-hint">They'll get a link and a 6-digit code — no account needed on their side.</span>
            </div>

            <div className="wiz-nav">
              <span />
              <button type="button" className="btn btn-primary" disabled={!canLeaveStep1()} onClick={() => setStep(1)}>Next</button>
            </div>
          </div>
        )}

        {step === 1 && (
          <div>
            <h2 className="wiz-title">Set your price</h2>
            <p className="wiz-subtitle">Set the price the negotiation should aim for and the highest price you can accept.</p>

            <div className="wiz-row">
              <div className="field">
                <label className="field-label" htmlFor="targetPrice">Target price</label>
                <input id="targetPrice" className="field-control num" inputMode="decimal" required value={targetPrice} onChange={(e) => setTargetPrice(e.target.value)} placeholder="108.75" />
              <span className="field-hint">The unit price you want to reach.</span>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="currency">Currency</label>
                <select id="currency" className="field-control" value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())}>
                  {['INR', 'USD', 'EUR', 'GBP'].map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="walkAwayPrice">Walk-away price</label>
              <input id="walkAwayPrice" className="field-control num" inputMode="decimal" required value={walkAwayPrice} onChange={(e) => setWalkAwayPrice(e.target.value)} placeholder="115.00" />
              <span className="field-hint">
                The maximum unit price the policy can approve. The supplier does not see this limit.
              </span>
            </div>

            {roomBp !== null && (
              <div className="wiz-room-readout">
                The walk-away price is <span className="num">{(roomBp / 100).toFixed(1)}%</span> above target.
                {roomWarning && (
                  <div className="notice notice-warning" style={{ marginTop: 'var(--spacing-2xs)' }}>
                    <div className="notice-body">{roomWarning}</div>
                  </div>
                )}
              </div>
            )}
            {targetScaled !== null && walkAwayScaled !== null && walkAwayScaled < targetScaled && (
              <div className="notice notice-error" style={{ marginTop: 'var(--spacing-2xs)' }}>
                <div className="notice-body">Walk-away must be at or above target for a lower-is-better price.</div>
              </div>
            )}

            <div className="wiz-nav">
              <button type="button" className="wiz-skip" onClick={() => setStep(0)}>Back</button>
              <button type="button" className="btn btn-primary" disabled={!canLeaveStep2()} onClick={() => setStep(2)}>Next</button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div>
            <h2 className="wiz-title">Review your settings</h2>
            <p className="wiz-subtitle">Pre-filled with sensible defaults. Skip straight to creating the negotiation if these work.</p>

            <div className="wiz-row">
              <div className="field">
                <label className="field-label" htmlFor="deadlineDays">Deadline</label>
                <input id="deadlineDays" className="field-control num" type="number" min={1} max={180} value={deadlineDays} onChange={(e) => setDeadlineDays(e.target.value)} />
                <span className="field-hint">Days from now.</span>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="plannedRounds">Planned rounds</label>
                <input id="plannedRounds" className="field-control num" type="number" min={1} max={100} value={plannedRounds} onChange={(e) => setPlannedRounds(e.target.value)} />
                <span className="field-hint">How the concession curve is paced.</span>
              </div>
            </div>

            <div className="field">
              <span className="field-label">Negotiation style</span>
              <div className="wiz-profile-options">
                {Object.values(POLICY_PROFILES).map((p) => (
                  <label key={p.key} className={`wiz-profile-option${policyProfile === p.key ? ' selected' : ''}`}>
                    <input type="radio" name="policyProfile" value={p.key} checked={policyProfile === p.key} onChange={() => setPolicyProfile(p.key)} />
                    <span>
                      <span className="wiz-profile-name">{p.name}</span>
                      <br />
                      <span className="wiz-profile-desc">{p.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="supplierCompanyName">Supplier company name</label>
              <input id="supplierCompanyName" className="field-control" value={supplierCompanyName} onChange={(e) => setSupplierCompanyName(e.target.value)} placeholder="Falls back to the email domain" />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="supplierRepresentativeName">Supplier contact name</label>
              <input id="supplierRepresentativeName" className="field-control" value={supplierRepresentativeName} onChange={(e) => setSupplierRepresentativeName(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="itemDescription">Notes</label>
              <textarea id="itemDescription" className="field-control" value={itemDescription} onChange={(e) => setItemDescription(e.target.value)} placeholder="Specification, delivery location, anything the bot's opener should reflect." />
            </div>

            <button
              type="button"
              className={`wiz-advanced-toggle${advancedOpen ? ' open' : ''}`}
              onClick={() => setAdvancedOpen((v) => !v)}
              aria-expanded={advancedOpen}
            >
              <span className="chev" aria-hidden="true">›</span>
              Advanced: weights and additional terms
            </button>

            {advancedOpen && (
              <div className="wiz-advanced-body">
                <div className="field">
                  <label className="field-label" htmlFor="priceWeightBp">Price weight</label>
                  <input id="priceWeightBp" className="field-control num" type="number" min={0} max={10000} value={priceWeightBp} onChange={(e) => setPriceWeightBp(e.target.value)} />
                  <span className="field-hint">Relative importance versus any other terms below, in basis points (10000 = full weight).</span>
                </div>

                {extraIssues.map((extra) => {
                  const t = EXTRA_ISSUE_TEMPLATES[extra.templateKey];
                  return (
                    <div key={extra.templateKey} className="wiz-issue-row">
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label className="field-label">{t.label} — target</label>
                        <input className="field-control num" type="number" value={extra.target} onChange={(e) => updateExtraIssue(extra.templateKey, { target: e.target.value })} />
                      </div>
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label className="field-label">Walk-away</label>
                        <input className="field-control num" type="number" value={extra.walkAway} onChange={(e) => updateExtraIssue(extra.templateKey, { walkAway: e.target.value })} />
                      </div>
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label className="field-label">Weight</label>
                        <input className="field-control num" type="number" value={extra.weightBp} onChange={(e) => updateExtraIssue(extra.templateKey, { weightBp: e.target.value })} />
                      </div>
                      <button type="button" className="btn btn-secondary" onClick={() => removeExtraIssue(extra.templateKey)}>Remove</button>
                    </div>
                  );
                })}

                {Object.entries(EXTRA_ISSUE_TEMPLATES).filter(([k]) => !extraIssues.some((i) => i.templateKey === k)).map(([key, t]) => (
                  <button key={key} type="button" className="btn btn-secondary" style={{ marginRight: 'var(--spacing-2xs)' }} onClick={() => addExtraIssue(key)}>
                    + {t.label}
                  </button>
                ))}
              </div>
            )}

            <div className="wiz-nav">
              <button type="button" className="wiz-skip" onClick={() => setStep(1)}>Back</button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? 'Creating…' : 'Create negotiation'}
              </button>
            </div>
          </div>
        )}
      </form>
      </div>
    </section>
  );
}
