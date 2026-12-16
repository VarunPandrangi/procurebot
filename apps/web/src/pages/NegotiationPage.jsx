// apps/web/src/pages/NegotiationPage.jsx
//
// The buyer's view of one negotiation: transcript, current positions per
// issue, the concession ledger made legible, the pending-reply countdown,
// and the escalation banner when the bot has stopped.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  negotiations as negotiationsApi, messages as messagesApi, ApiError,
} from '../lib/api.js';
import { useAuth } from '../lib/useAuth.jsx';
import { useNegotiationRoom, useSocketEvent } from '../lib/socket.jsx';
import { useToast } from '../components/Toast.jsx';
import StateBadge from '../components/StateBadge.jsx';
import EscalationBanner from '../components/EscalationBanner.jsx';
import Transcript from '../components/Transcript.jsx';
import ConfirmDialog from '../components/ConfirmDialog.jsx';
import {
  formatMoney, formatBp, countdownTo, moveLabel,
} from '../lib/format.js';
import './negotiation.css';

const CLOSE_REASONS = [
  { key: 'concluded', label: 'Mark concluded' },
  { key: 'walked_away', label: 'Walk away' },
  { key: 'abandoned', label: 'Abandon' },
];

export default function NegotiationPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { emailVerified } = useAuth();

  const [negotiation, setNegotiation] = useState(null);
  const [state, setState] = useState(null);
  const [msgs, setMsgs] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [composer, setComposer] = useState('');
  const [sending, setSending] = useState(false);
  const [busyAction, setBusyAction] = useState(null);
  const [closeReason, setCloseReason] = useState(null);
  const [now, setNow] = useState(Date.now());

  const joinError = useNegotiationRoom(id);

  const load = useCallback(async () => {
    const [neg, st, msgList] = await Promise.all([
      negotiationsApi.get(id),
      negotiationsApi.state(id),
      messagesApi.list(id, { limit: 200 }),
    ]);
    setNegotiation(neg);
    setState(st);
    setMsgs(msgList.messages);
  }, [id]);

  useEffect(() => {
    setLoadError(null);
    load().catch((err) => setLoadError(
      err instanceof ApiError && err.isNotFound
        ? 'This negotiation was not found.'
        : err.message,
    ));
  }, [load]);

  // Countdown ticks once a second; also drives when a "sent" bot message
  // stops reading as pending once its visibleAt passes.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useSocketEvent('message', (message) => {
    if (message.negotiationId !== id) return;
    setMsgs((prev) => {
      if (!prev) return prev;
      if (prev.some((m) => m.id === message.id)) {
        return prev.map((m) => (m.id === message.id ? message : m));
      }
      return [...prev, message];
    });
    // A new message can also mean roundNumber/pendingReplyAt moved, or
    // escalation cleared because the buyer just replied — the message
    // list alone can't tell us that, so refresh the negotiation row too.
    negotiationsApi.get(id).then(setNegotiation).catch(() => {});
  });

  useSocketEvent('needs_review', (payload) => {
    if (payload.negotiationId !== id) return;
    load().catch(() => {});
    toast.warning('The negotiation assistant needs your input.', 8000);
  });

  const pendingCountdown = negotiation?.pendingReplyAt
    ? countdownTo(negotiation.pendingReplyAt, now)
    : null;

  async function handleSend(e) {
    e.preventDefault();
    const content = composer.trim();
    if (!content) return;
    setSending(true);
    try {
      const message = await messagesApi.create(id, content);
      setMsgs((prev) => (prev.some((m) => m.id === message.id) ? prev : [...(prev ?? []), message]));
      setComposer('');
      // Posting clears escalation server-side — reflect that locally
      // without waiting for the socket round trip.
      if (negotiation?.status === 'escalated') {
        setNegotiation((prev) => (prev ? { ...prev, status: 'active', escalationReason: null } : prev));
      }
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSending(false);
    }
  }

  // send/close/resume all return the BARE negotiations row — no
  // supplierCompanyName/supplierEmail, which only the joined query
  // behind GET /:id and GET / provide (services/negotiations.js#getNegotiationWithSupplier).
  // Replacing state wholesale with one of these responses silently
  // dropped the supplier's name from the header — caught by actually
  // clicking Resume in the browser, not by reading the code. Merging
  // keeps whatever the initial load already had.
  function mergeNegotiation(partial) {
    setNegotiation((prev) => (prev ? { ...prev, ...partial } : partial));
  }

  async function handleResume() {
    setBusyAction('resume');
    try {
      const updated = await negotiationsApi.resume(id);
      mergeNegotiation(updated);
      toast.success('Resumed.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSendToSupplier() {
    setBusyAction('send');
    try {
      const { negotiation: updated } = await negotiationsApi.send(id);
      mergeNegotiation(updated);
      toast.success('Supplier invitation sent.');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED') {
        toast.error('Verify your email before sending a real negotiation — check Settings.');
      } else {
        toast.error(err.message);
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClose(outcomeReason) {
    setBusyAction('close');
    try {
      const updated = await negotiationsApi.close(id, outcomeReason);
      mergeNegotiation(updated);
      toast.success('Negotiation closed.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyAction(null);
      setCloseReason(null);
    }
  }

  async function handleReissue() {
    setBusyAction('reissue');
    try {
      await negotiationsApi.reissueAccess(id);
      toast.success('New access link and code emailed to the supplier.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyAction(null);
    }
  }

  const canSend = negotiation && negotiation.status !== 'closed';
  const isClosed = negotiation?.status === 'closed';
  const isDraft = negotiation?.status === 'draft';

  const latestDecision = state?.latestDecision;

  if (loadError) {
    return (
      <div className="neg-shell">
        <div className="notice notice-error"><div className="notice-body">{loadError}</div></div>
      </div>
    );
  }

  if (!negotiation || !state || !msgs) {
    return (
      <div className="neg-shell">
        <div className="skeleton" style={{ height: '28px', width: '260px', marginBottom: 'var(--spacing-md)' }} />
        <div className="skeleton" style={{ height: '200px' }} />
      </div>
    );
  }

  return (
    <div className="neg-shell">
      <div className="neg-header">
        <div>
          <h1 className="neg-title">{negotiation.name}</h1>
          <div className="neg-subtitle">
            {negotiation.itemName !== negotiation.name && `${negotiation.itemName} · `}
            {negotiation.supplierCompanyName ?? negotiation.supplierEmail}
          </div>
          <div style={{ marginTop: 'var(--spacing-2xs)', display: 'flex', gap: 'var(--spacing-sm)', alignItems: 'center' }}>
            <StateBadge negotiation={negotiation} now={now} />
            {pendingCountdown && (
              <span className="neg-countdown">reply in {pendingCountdown}</span>
            )}
            <span className="num" style={{ color: 'var(--color-text-tertiary)', fontSize: 'var(--font-size-13)' }}>
              round {negotiation.roundNumber}/{negotiation.plannedRounds}
            </span>
          </div>
        </div>

        <div className="neg-actions">
          <Link className="neg-action-link" to={`/negotiations/${id}/transcript`}>Export transcript</Link>
          {isDraft && (
            <button type="button" className="btn btn-primary" onClick={handleSendToSupplier} disabled={busyAction === 'send'}>
              {busyAction === 'send' ? 'Sending…' : 'Send to supplier'}
            </button>
          )}
          {!isDraft && !isClosed && (
            <button type="button" className="neg-action-link" onClick={handleReissue} disabled={busyAction === 'reissue'}>
              Reissue access
            </button>
          )}
          {!isClosed && (
            <button type="button" className="neg-action-link" onClick={() => setCloseReason('menu')} disabled={busyAction === 'close'}>
              Close
            </button>
          )}
        </div>
      </div>

      {!emailVerified && isDraft && (
        <div className="notice notice-warning" style={{ marginBottom: 'var(--spacing-md)' }}>
          <div className="notice-body">Verify your email in Settings before sending this to a real supplier.</div>
        </div>
      )}

      {joinError && (
        <div className="notice notice-warning" style={{ marginBottom: 'var(--spacing-md)' }}>
          <div className="notice-body">Live updates could not connect: {joinError.message}</div>
        </div>
      )}

      <EscalationBanner negotiation={negotiation} onResume={handleResume} busy={busyAction === 'resume'} />

      {closeReason === 'menu' && (
        <div className="notice notice-neutral" style={{ marginBottom: 'var(--spacing-md)' }}>
          <div className="notice-body">
            <div style={{ marginBottom: 'var(--spacing-2xs)' }}>How did this end?</div>
            <div style={{ display: 'flex', gap: 'var(--spacing-2xs)', flexWrap: 'wrap' }}>
              {CLOSE_REASONS.map((r) => (
                <button key={r.key} type="button" className="btn btn-secondary" onClick={() => setCloseReason(r.key)}>
                  {r.label}
                </button>
              ))}
              <button type="button" className="wiz-skip" onClick={() => setCloseReason(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!closeReason && closeReason !== 'menu'}
        title="Close this negotiation?"
        message={closeReason && closeReason !== 'menu' ? `This will close the negotiation as "${closeReason.replace('_', ' ')}". This cannot be undone.` : ''}
        confirmText="Close negotiation"
        danger
        onCancel={() => setCloseReason(null)}
        onConfirm={() => handleClose(closeReason)}
      />

      <div className="neg-layout">
        <div>
          <Transcript
            messages={msgs}
            viewerRole="buyer"
            counterpartyName={negotiation.supplierCompanyName ?? 'Supplier'}
            pendingCountdown={pendingCountdown}
          />

          {canSend && (
            <form className="composer" onSubmit={handleSend}>
              <textarea
                className="field-control"
                aria-label="Message"
                placeholder="Reply, or intervene directly…"
                value={composer}
                onChange={(e) => setComposer(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) handleSend(e); }}
              />
              <button type="submit" className="btn btn-primary" disabled={sending || !composer.trim()}>
                {sending ? 'Sending…' : 'Send'}
              </button>
            </form>
          )}
        </div>

        <div className="neg-side">
          <div>
            <div className="neg-panel-title">Positions</div>
            {state.issues.length === 0 && <div className="empty-line">No issues configured.</div>}
            {state.issues.map((issue) => (
              <div key={issue.id} className="neg-issue">
                <div className="neg-issue-key">{issue.issueKey.replace(/_/g, ' ')}</div>
                <div className="neg-issue-grid">
                  <div><div className="lbl">Target</div><span className="num">{formatMoney(issue.targetValue, issue.valueScale, issue.currency) ?? '—'}</span></div>
                  <div><div className="lbl">Floor</div><span className="num">{formatMoney(issue.walkAwayValue, issue.valueScale, issue.currency) ?? '—'}</span></div>
                  <div><div className="lbl">Ours</div><span className="num">{formatMoney(issue.ourValue, issue.valueScale, issue.currency) ?? '—'}</span></div>
                  <div><div className="lbl">Theirs</div><span className="num">{formatMoney(issue.theirValue, issue.valueScale, issue.currency) ?? '—'}</span></div>
                </div>
                <div style={{ marginTop: 'var(--spacing-3xs)', fontSize: 'var(--font-size-2xs)', color: 'var(--color-text-tertiary)' }}>
                  budget remaining <span className="num" style={{ display: 'inline' }}>{formatMoney(issue.remainingBudget, issue.valueScale, issue.currency)}</span>
                </div>
              </div>
            ))}
          </div>

          {latestDecision && (
            <div>
              <div className="neg-panel-title">Last decision</div>
              <div className="neg-decision">
                Round {latestDecision.roundNumber}: <span className="move">{moveLabel(latestDecision.move)}</span>
                <div style={{ marginTop: 'var(--spacing-2xs)' }}>{latestDecision.rationale}</div>
              </div>
            </div>
          )}

          <div>
            <div className="neg-panel-title">Concession ledger</div>
            {state.ledger.length === 0 && <div className="empty-line">No concessions yet.</div>}
            {state.ledger.map((entry, i) => (
              <div key={i} className="neg-ledger-entry">
                <span className="neg-ledger-round">R{entry.roundNumber}</span>
                {entry.direction === 'given' ? 'We gave' : 'They gave'}
                {' '}<span className="num" style={{ display: 'inline' }}>{formatBp(entry.magnitudeBpOfBudget)}</span>
                {' '}of {entry.issueKey?.replace(/_/g, ' ') ?? 'budget'}
                {entry.pairedAsk?.issueKey && ` · asked for ${entry.pairedAsk.issueKey.replace(/_/g, ' ')}`}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
