// apps/web/src/pages/SettingsPage.jsx

import { useEffect, useState } from 'react';
import { org as orgApi, invites as invitesApi, auth as authApi } from '../lib/api.js';
import { useAuth } from '../lib/useAuth.jsx';
import { useToast } from '../components/Toast.jsx';
import ConfirmDialog from '../components/ConfirmDialog.jsx';
import { timeAgo } from '../lib/format.js';
import './settings.css';

function ProfileSection() {
  const { userId, role, emailVerified, refresh } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  async function resend() {
    setBusy(true);
    try {
      await authApi.resendVerification();
      toast.success('Verification email sent.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">Profile</div>
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-name">Role</div>
          <div className="settings-row-sub">{role}</div>
        </div>
      </div>
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-name">Email verification</div>
          <div className="settings-row-sub">
            {emailVerified ? 'Verified' : 'Not verified — required to invite teammates or send a real negotiation'}
          </div>
        </div>
        {!emailVerified && (
          <button type="button" className="btn btn-secondary" onClick={resend} disabled={busy}>
            {busy ? 'Sending…' : 'Resend'}
          </button>
        )}
      </div>
      <div className="settings-row-sub" style={{ marginTop: 'var(--spacing-2xs)' }}>User ID: {userId}</div>
    </div>
  );
}

function OrganizationSection({ organization }) {
  if (!organization) return null;
  const { plan } = organization;
  return (
    <div className="settings-section">
      <div className="settings-section-title">Organization</div>
      <div className="settings-section-sub">{organization.name}</div>
      <div className="settings-stat-grid">
        <div>
          <div className="settings-stat-label">Plan</div>
          <div className="settings-stat-value" style={{ fontFamily: 'var(--font-sans)' }}>{plan.name}</div>
        </div>
        <div>
          <div className="settings-stat-label">Members</div>
          <div className="settings-stat-value">{organization.memberCount}{plan.seats ? ` / ${plan.seats}` : ''}</div>
        </div>
        <div>
          <div className="settings-stat-label">Negotiations / mo</div>
          <div className="settings-stat-value">{plan.negotiationsPerMonth ?? '∞'}</div>
        </div>
        <div>
          <div className="settings-stat-label">Audit retention</div>
          <div className="settings-stat-value">{plan.auditLogRetentionDays}d</div>
        </div>
      </div>
    </div>
  );
}

function BillingSection({ organization }) {
  if (!organization) return null;
  return (
    <div className="settings-section">
      <div className="settings-section-title">Billing</div>
      <div className="settings-section-sub">
        You're on the {organization.plan.name} plan. Plan changes and payment methods aren't available from
        this screen yet.
      </div>
    </div>
  );
}

function LlmSection() {
  const [llm, setLlm] = useState(null);
  useEffect(() => { orgApi.llm().then(setLlm).catch(() => {}); }, []);

  return (
    <div className="settings-section">
      <div className="settings-section-title">LLM</div>
      <div className="settings-section-sub">
        Managed by ProcureBot. Bringing your own key isn't available yet.
      </div>
      {llm && (
        <div className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-name">{llm.provider}{llm.model ? ` · ${llm.model}` : ''}</div>
            <div className="settings-row-sub">{llm.hasKey ? 'Configured' : 'No key configured in this environment'}</div>
          </div>
        </div>
      )}
    </div>
  );
}

function MembersSection({ canManage }) {
  const toast = useToast();
  const [members, setMembers] = useState(null);
  const [pendingRemove, setPendingRemove] = useState(null);

  useEffect(() => { orgApi.members().then((r) => setMembers(r.members)).catch(() => {}); }, []);

  async function changeRole(membershipId, role) {
    try {
      await orgApi.updateMemberRole(membershipId, role);
      setMembers((prev) => prev.map((m) => (m.membershipId === membershipId ? { ...m, role } : m)));
      toast.success('Role updated.');
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function remove(membershipId) {
    try {
      await orgApi.removeMember(membershipId);
      setMembers((prev) => prev.filter((m) => m.membershipId !== membershipId));
      toast.success('Member removed.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setPendingRemove(null);
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">Members</div>
      {members === null && <div className="skeleton" style={{ height: '40px' }} />}
      {members?.map((m) => (
        <div key={m.membershipId} className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-name">{m.email}</div>
            {/* acceptedAt is null both for a member who is genuinely
                still pending AND for the org's original owner, who
                never went through the accept-invite flow — the API
                doesn't return enough to tell those apart
                (services/org.js#listMembers has no invitedByUserId).
                createdAt is unambiguous for everyone. */}
            <div className="settings-row-sub">Joined {timeAgo(m.createdAt)}</div>
          </div>
          {canManage ? (
            <div style={{ display: 'flex', gap: 'var(--spacing-2xs)', alignItems: 'center' }}>
              <select
                className="field-control"
                style={{ width: 'auto' }}
                value={m.role}
                onChange={(e) => changeRole(m.membershipId, e.target.value)}
              >
                <option value="owner">Owner</option>
                <option value="admin">Admin</option>
                <option value="member">Member</option>
              </select>
              <button type="button" className="btn btn-secondary" onClick={() => setPendingRemove(m)}>Remove</button>
            </div>
          ) : (
            <span className="settings-row-sub" style={{ textTransform: 'capitalize' }}>{m.role}</span>
          )}
        </div>
      ))}

      <ConfirmDialog
        open={!!pendingRemove}
        title="Remove this member?"
        message={pendingRemove ? `${pendingRemove.email} will lose access to this organization.` : ''}
        confirmText="Remove"
        danger
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => remove(pendingRemove.membershipId)}
      />
    </div>
  );
}

function InvitesSection({ canManage, emailVerified }) {
  const toast = useToast();
  const [invites, setInvites] = useState(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!canManage) return;
    invitesApi.list().then((r) => setInvites(r.invites)).catch(() => {});
  }, [canManage]);

  if (!canManage) return null;

  async function sendInvite(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const invite = await invitesApi.create({ email, role });
      setInvites((prev) => [...(prev ?? []), invite]);
      setEmail('');
      toast.success('Invite sent.');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(inviteId) {
    try {
      await invitesApi.revoke(inviteId);
      setInvites((prev) => prev.filter((i) => i.id !== inviteId));
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">Invites</div>
      {!emailVerified && (
        <div className="notice notice-warning" style={{ marginBottom: 'var(--spacing-sm)' }}>
          <div className="notice-body">Verify your email before inviting teammates.</div>
        </div>
      )}
      <form className="settings-invite-form" onSubmit={sendInvite}>
        <input
          className="field-control"
          type="email"
          placeholder="teammate@company.com"
          required
          disabled={!emailVerified}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <select className="field-control" style={{ width: 'auto' }} value={role} onChange={(e) => setRole(e.target.value)} disabled={!emailVerified}>
          <option value="member">Member</option>
          <option value="admin">Admin</option>
        </select>
        <button type="submit" className="btn btn-primary" disabled={busy || !emailVerified}>
          {busy ? 'Sending…' : 'Invite'}
        </button>
      </form>
      {invites?.map((i) => (
        <div key={i.id} className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-name">{i.email}</div>
            <div className="settings-row-sub">Pending · {i.role}</div>
          </div>
          <button type="button" className="btn btn-secondary" onClick={() => revoke(i.id)}>Revoke</button>
        </div>
      ))}
    </div>
  );
}

export default function SettingsPage() {
  const { organization, canManage, emailVerified } = useAuth();

  return (
    <div className="settings-shell">
      <h1 className="settings-title">Settings</h1>
      <ProfileSection />
      <OrganizationSection organization={organization} />
      <MembersSection canManage={canManage} />
      <InvitesSection canManage={canManage} emailVerified={emailVerified} />
      <BillingSection organization={organization} />
      <LlmSection />
    </div>
  );
}
