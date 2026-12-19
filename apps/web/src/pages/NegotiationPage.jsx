// apps/web/src/pages/NegotiationPage.jsx
//
// The buyer's view of one negotiation: transcript, current positions per
// issue, the concession ledger made legible, the pending-reply countdown,
// and the escalation banner when the bot has stopped.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  negotiations as negotiationsApi, messages as messagesApi, ApiError,
} from '../lib/api.js';
import { useAuth } from '../lib/useAuth.jsx';
import { readTranscript, mergeMessage } from '../lib/transcript.js';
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
  return <BuyerConversation key={id} id={id} />;
}

function BuyerConversation({ id }) {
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

  const revision = useRef(0);

  const load = useCallback(async () => {
    const request = ++revision.current;
    const [neg, st, msgList] = await Promise.all([
      negotiationsApi.get(id),
      negotiationsApi.state(id),
      readTranscript((params) => messagesApi.list(id, params)),
    ]);
    if (request !== revision.current) return;
    setLoadError(null);
    setNegotiation(neg);
    setState(st);
    setMsgs(msgList);
  }, [id]);

  const refresh = useCallback(() => {
    const request = revision.current + 1;
    load().catch((err) => {
      if (revision.current === request) {
        setLoadError(err instanceof ApiError && err.isNotFound
          ? 'This negotiation was not found.' : err.message);
      }
    });
  }, [load]);

  const joinError = useNegotiationRoom(id, refresh);
  useEffect(refresh, [refresh]);

  // Countdown ticks once a second; also drives when a "sent" bot message
  // stops reading as pending once its visibleAt passes.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useSocketEvent('message', (message) => {
    if (message.negotiationId !== id) return;
    setMsgs((prev) => mergeMessage(prev, message));
    // Reconcile the transcript, round and issue positions from the same refresh.
    refresh();
  });

  useSocketEvent('needs_review', (payload) => {
    if (payload.negotiationId !== id) return;
    refresh();
    toast.warning('The negotiation assistant needs your input.', 8000);
  });

  const pendingCountdown = negotiation?.pendingReplyAt
    ? countdownTo(negotiation.pendingReplyAt, now)
    : null;

  async function handleSend(e) {
    e.preventDefault();
    const content = composer.trim();
    if (!content || sending) return;
    setSending(true);
    try {
      const message = await messagesApi.create(id, content);
      setMsgs((prev) => mergeMessage(prev, message));
      setComposer((draft) => draft === composer ? '' : draft);
      // Posting clears escalation server-side — reflect that locally
      // without waiting for the socket round trip.
      if (negotiation?.status === 'escalated') {
        setNegotiation((prev) => (prev ? { ...prev, status: 'active', escalatedAt: null, escalationReason: null } : prev));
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

  if (loadError && !negotiation) {
    return (
      <div className="neg-shell">
        <div className="notice notice-error"><div className="notice-body">{loadError} <button type="button" onClick={refresh}>Retry</button></div></div>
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
    <article className="neg-shell neg-workspace" aria-labelledby="neg-title">
      <header className="neg-header">
        <div>
          <Link to="/" className="neg-back"><span aria-hidden="true">←</span> Negotiations</Link>
          <h1 className="neg-title" id="neg-title">{negotiation.name}</h1>
          <p className="neg-subtitle">
            {negotiation.itemName !== negotiation.name && `${negotiation.itemName} · `}
            {negotiation.supplierCompanyName ?? negotiation.supplierEmail}
          </p>
        </div>
        <div className="neg-actions">
          <Link className="neg-action-link" to={`/negotiations/${id}/transcript`}>Export transcript</Link>
          {isDraft && (
            <button type="button" className="btn btn-primary" onClick={handleSendToSupplier} disabled={busyAction === 'send'}>
              {busyAction === 'send' ? 'Sending…' : 'Send to supplier'}
            </button>
          )}
          {!isClosed && (
            <details className="neg-management">
              <summary>Manage</summary>
              <div>
                {!isDraft && (
                  <button type="button" onClick={handleReissue} disabled={busyAction === 'reissue'}>
                    Reissue supplier access
                  </button>
                )}
                <button type="button" onClick={(event) => {
                  event.currentTarget.closest('details').open = false;
                  setCloseReason('menu');
                }} disabled={busyAction === 'close'}>
                  Close negotiation
                </button>
              </div>
            </details>
          )}
        </div>
      </header>
      <div className="neg-status-line">
        <StateBadge negotiation={negotiation} now={now} />
        <span>Round {negotiation.roundNumber} of {negotiation.plannedRounds}</span>
        {pendingCountdown && <span className="neg-countdown">Reply in {pendingCountdown}</span>}
      </div>

      {!emailVerified && isDraft && (
        <div className="notice notice-warning" style={{ marginBottom: 'var(--spacing-md)' }}>
          <div className="notice-body">Verify your email in Settings before sending this to a real supplier.</div>
        </div>
      )}

      {loadError && <p role="alert">Refresh failed. <button type="button" onClick={refresh}>Retry</button></p>}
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
        <section className="neg-conversation" aria-labelledby="conversation-title">
          <h2 id="conversation-title" className="neg-section-title">Conversation</h2>
          <Transcript
            messages={msgs}
            viewerRole="buyer"
            counterpartyName={negotiation.supplierCompanyName ?? 'Supplier'}
            pendingCountdown={pendingCountdown}
          />

          {canSend && (
            <form className="composer" onSubmit={handleSend}>
              <textarea
                id="neg-message"
                className="field-control"
                aria-label="Message"
                placeholder="Write to the supplier…"
                value={composer}
                onChange={(e) => setComposer(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) handleSend(e);
                }}
              />
              <button type="submit" className="btn btn-primary" disabled={sending || !composer.trim()}>
                {sending ? 'Sending…' : 'Send'}
              </button>
            </form>
          )}
        </section>

        <aside className="neg-side" aria-labelledby="buyer-terms-title">
          <div>
            <h2 id="buyer-terms-title" className="neg-section-title">Buying terms</h2>
            <p className="neg-private">Private to your organization</p>
            {state.issues.length === 0 && <div className="empty-line">No issues configured.</div>}
            {state.issues.map((issue) => (
              <div key={issue.id} className="neg-issue">
                <h3 className="neg-issue-key">{issue.issueKey.replace(/_/g, ' ')}</h3>
                <dl className="neg-issue-grid">
                  <div><dt>Target</dt><dd>{formatMoney(issue.targetValue, issue.valueScale, issue.currency) ?? '—'}</dd></div>
                  <div><dt>Walk-away</dt><dd>{formatMoney(issue.walkAwayValue, issue.valueScale, issue.currency) ?? '—'}</dd></div>
                  <div><dt>Your offer</dt><dd>{formatMoney(issue.ourValue, issue.valueScale, issue.currency) ?? '—'}</dd></div>
                  <div><dt>Supplier offer</dt><dd>{formatMoney(issue.theirValue, issue.valueScale, issue.currency) ?? '—'}</dd></div>
                  <div className="neg-budget"><dt>Concession budget left</dt><dd>{formatMoney(issue.remainingBudget, issue.valueScale, issue.currency) ?? '—'}</dd></div>
                </dl>
              </div>
            ))}
          </div>

          {latestDecision && (
            <div>
              <h3 className="neg-panel-title">Last decision</h3>
              <div className="neg-decision">
                Round {latestDecision.roundNumber}: <span className="move">{moveLabel(latestDecision.move)}</span>
                <div style={{ marginTop: 'var(--spacing-2xs)' }}>{latestDecision.rationale}</div>
              </div>
            </div>
          )}

          <div>
            <h3 className="neg-panel-title">Concession history</h3>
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
        </aside>
      </div>
    </article>
  );
}
