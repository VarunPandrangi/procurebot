// apps/web/src/pages/DashboardPage.jsx
//
// docs/DESIGN-PRINCIPLES.md: dense and scannable, sortable, filterable,
// escalated first and always visible. A table, not a card grid — six
// negotiations should fit on one screen without scrolling.
//
// Deliberately does NOT show a live price column here. The list endpoint
// (services/negotiations.js#listNegotiations) returns the negotiation
// row plus supplier identity, not per-issue positions — those live
// behind GET /:id/state (services/negotiationState.js), which joins the
// concession ledger and is not something a list of N rows should each
// pay for. Price and position belong on the negotiation detail view,
// where exactly one state is fetched.

import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Toggle } from '@base-ui/react/toggle';
import { ToggleGroup } from '@base-ui/react/toggle-group';
import { negotiations as negotiationsApi } from '../lib/api.js';
import AssemblyStage from '../components/AssemblyStage.jsx';
import { useToast } from '../components/Toast.jsx';
import StateBadge from '../components/StateBadge.jsx';
import { deriveState, deadlineLabel, timeAgo } from '../lib/format.js';
import './dashboard.css';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'draft', label: 'Draft' },
  { key: 'awaiting_supplier', label: 'Awaiting supplier' },
  { key: 'active', label: 'Live' },
  { key: 'escalated', label: 'Escalated' },
  { key: 'closed', label: 'Closed' },
];

function SortHeader({ label, sortKey, sort, setSort, className }) {
  const active = sort.key === sortKey;
  return (
    <th className={className} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        onClick={() => setSort((s) => (
          s.key === sortKey ? { key: sortKey, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key: sortKey, dir: 'asc' }
        ))}
      >
        {label}
        {active && <span aria-hidden="true">{sort.dir === 'asc' ? ' ↑' : ' ↓'}</span>}
      </button>
    </th>
  );
}

export default function DashboardPage() {
  const toast = useToast();
  const [rows, setRows] = useState(null); // null = loading
  const [total, setTotal] = useState(0);
  const [loadError, setLoadError] = useState(null);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState({ key: 'updatedAt', dir: 'desc' });

  useEffect(() => {
    let cancelled = false;
    negotiationsApi.list({ limit: 100 })
      .then((res) => {
        if (cancelled) return;
        setRows(res.negotiations);
        setTotal(res.total);
      })
      .catch((err) => { if (!cancelled) setLoadError(err.message); });
    return () => { cancelled = true; };
  }, []);

  const counts = useMemo(() => {
    const c = { all: rows?.length ?? 0 };
    for (const key of ['draft', 'awaiting_supplier', 'active', 'escalated', 'closed']) {
      c[key] = rows?.filter((r) => r.status === key).length ?? 0;
    }
    return c;
  }, [rows]);

  const visible = useMemo(() => {
    if (!rows) return [];
    const q = search.trim().toLowerCase();

    const matches = (r) => {
      if (q && !`${r.name} ${r.itemName} ${r.supplierCompanyName ?? ''}`.toLowerCase().includes(q)) return false;
      if (filter === 'all') return true;
      // Escalated rows stay visible under every filter — the buyer
      // browsing "Live" should not lose track of one that needs them.
      if (r.status === 'escalated') return true;
      return r.status === filter;
    };

    const sorted = [...rows].filter(matches).sort((a, b) => {
      // Escalated always sorts to the top, regardless of the chosen
      // column — that ranking is not something a buyer should have to
      // ask for.
      if (a.status === 'escalated' && b.status !== 'escalated') return -1;
      if (b.status === 'escalated' && a.status !== 'escalated') return 1;

      let av = a[sort.key];
      let bv = b[sort.key];
      if (sort.key === 'deadlineAt' || sort.key === 'updatedAt') {
        av = av ? new Date(av).getTime() : 0;
        bv = bv ? new Date(bv).getTime() : 0;
      } else {
        av = (av ?? '').toString().toLowerCase();
        bv = (bv ?? '').toString().toLowerCase();
      }
      if (av < bv) return sort.dir === 'asc' ? -1 : 1;
      if (av > bv) return sort.dir === 'asc' ? 1 : -1;
      return 0;
    });

    return sorted;
  }, [rows, filter, search, sort]);

  const upcoming = useMemo(() => {
    const now = Date.now();
    return (rows ?? [])
      .filter((r) => r.status !== 'draft' && r.status !== 'closed' && Date.parse(r.deadlineAt) > now)
      .sort((a, b) => Date.parse(a.deadlineAt) - Date.parse(b.deadlineAt))
      .slice(0, 3);
  }, [rows]);

  async function handleResume(id, e) {
    e.preventDefault();
    e.stopPropagation();
    try {
      const updated = await negotiationsApi.resume(id);
      setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...updated } : r)));
      toast.success('Resumed. The bot will run again on the next supplier message.');
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <div className="dash-workspace">
      <header className="dash-hero">
        <div>
          <h1 className="dash-title">Negotiations</h1>
          <p>Track supplier responses, review decisions, and keep buying deadlines in view.</p>
          <Link to="/negotiations/new" className="dash-start">New negotiation <span aria-hidden="true">↗</span></Link>
        </div>
        <AssemblyStage className="dash-assembly" />
      </header>

      {loadError && (
        <div className="notice notice-error" style={{ marginBottom: 'var(--spacing-md)' }}>
          <div className="notice-body">Could not load negotiations: {loadError}</div>
        </div>
      )}

      {rows === null && !loadError && (
        <div>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton" style={{ height: '36px', marginBottom: 'var(--spacing-2xs)' }} />
          ))}
        </div>
      )}

      {rows !== null && rows.length === 0 && (
        <section className="dash-first" aria-labelledby="dash-first-title">
          <h2 id="dash-first-title">Prepare your first negotiation</h2>
          <dl>
            <div><dt>Define the purchase</dt><dd>Have the item, quantity, and supplier’s email ready.</dd></div>
            <div><dt>Set price guardrails</dt><dd>Choose a target price and the most you are willing to pay.</dd></div>
            <div><dt>Review the invitation</dt><dd>Save a draft and send it once the buying terms are ready.</dd></div>
          </dl>
        </section>
      )}

      {rows !== null && rows.length > 0 && (
        <>
          <div className="dash-overview">
            <section aria-labelledby="dash-queue-title">
              <h2 id="dash-queue-title">Pipeline</h2>
              <div className="dash-pipeline">
                {[
                  ['escalated', 'Needs input'],
                  ['awaiting_supplier', 'Awaiting supplier'],
                  ['active', 'Live'],
                  ['closed', 'Closed'],
                ].map(([key, label]) => (
                  <button key={key} type="button" onClick={() => setFilter(key)}
                    aria-pressed={filter === key} className={`dash-metric dash-metric-${key}`}>
                    <strong>{counts[key]}</strong>
                    {label}
                  </button>
                ))}
              </div>
              {total > rows.length && <p className="dash-note">Showing the {rows.length} most recently updated of {total} negotiations.</p>}
            </section>
            <section className="dash-dates" aria-labelledby="dash-dates-title">
              <h2 id="dash-dates-title">Upcoming deadlines</h2>
              {upcoming.length === 0 ? <p>No open negotiations have an upcoming deadline.</p> : (
                <ul>
                  {upcoming.map((r) => (
                    <li key={r.id}>
                      <Link to={`/negotiations/${r.id}`}>{r.name}</Link>
                      <time dateTime={r.deadlineAt}>{deadlineLabel(r.deadlineAt)}</time>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
          <div className="dash-filters">
            <ToggleGroup className="dash-tabs" aria-label="Filter negotiations" value={[filter]}
              onValueChange={(value) => { if (value.length) setFilter(value[0]); }}>
              {FILTERS.map((f) => (
                <Toggle key={f.key} value={f.key} className="dash-chip">
                  {f.label}<span className="count">{counts[f.key] ?? 0}</span>
                </Toggle>
              ))}
            </ToggleGroup>
            <input
              className="field-control dash-search"
              placeholder="Search…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search negotiations"
            />
          </div>

          {visible.length === 0 ? (
            <div className="empty">
              <div className="empty-line">Nothing matches this filter.</div>
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>State</th>
                    <SortHeader label="Name" sortKey="name" sort={sort} setSort={setSort} />
                    <SortHeader label="Supplier" sortKey="supplierCompanyName" sort={sort} setSort={setSort} />
                    <th className="num">Round</th>
                    <SortHeader label="Deadline" sortKey="deadlineAt" sort={sort} setSort={setSort} className="num" />
                    <SortHeader label="Updated" sortKey="updatedAt" sort={sort} setSort={setSort} className="num" />
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => {
                    const state = deriveState(r);
                    return (
                      <tr
                        key={r.id}
                        className={r.status === 'escalated' ? 'is-escalated' : undefined}
                      >
                        <td style={{ width: '140px' }}><StateBadge negotiation={r} /></td>
                        <td>
                          <Link className="dash-record-link" to={`/negotiations/${r.id}`}>{r.name}</Link>
                          {/* The wizard defaults name to itemName (there is no
                              separate "negotiation name" field in step 1) — only
                              show the second line when a buyer has actually made
                              them different, or every row repeats itself. */}
                          {r.itemName !== r.name && <div className="dash-item-name">{r.itemName}</div>}
                        </td>
                        <td className="muted">{r.supplierCompanyName ?? '—'}</td>
                        <td className="num">{r.roundNumber}/{r.plannedRounds}</td>
                        <td className="num muted">{deadlineLabel(r.deadlineAt) ?? '—'}</td>
                        <td className="num muted">{timeAgo(r.updatedAt) ?? '—'}</td>
                        <td style={{ width: '90px' }}>
                          {state.key === 'escalated' && (
                            <button type="button" className="btn btn-secondary" style={{ minHeight: 0, padding: '4px 10px', fontSize: 'var(--font-size-xs)' }} onClick={(e) => handleResume(r.id, e)}>
                              Resume
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
