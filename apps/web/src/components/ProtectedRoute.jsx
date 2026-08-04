// apps/web/src/components/ProtectedRoute.jsx
//
// apps/web/CLAUDE.md: "Every route that shows customer data sits behind
// the protected-route wrapper. A page that renders before auth resolves
// will flash another org's cached data."
//
// So while status is 'loading' this renders a skeleton and NOTHING else
// — not the children with empty props, not a spinner over a rendered
// page. The children are not mounted at all until the server has said
// who we are.

import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/useAuth.jsx';

export default function ProtectedRoute({ children, requireRole = null }) {
  const { isLoading, isAuthed, role } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <div className="responsive-container" style={{ paddingTop: 'var(--spacing-lg)' }} aria-busy="true">
        <div className="skeleton" style={{ width: '180px', height: '20px', marginBottom: 'var(--spacing-md)' }} />
        <div className="skeleton" style={{ height: '14px', marginBottom: 'var(--spacing-xs)' }} />
        <div className="skeleton" style={{ height: '14px', marginBottom: 'var(--spacing-xs)', width: '80%' }} />
        <div className="skeleton" style={{ height: '14px', width: '60%' }} />
        <span className="sr-only">Loading</span>
      </div>
    );
  }

  if (!isAuthed) {
    // `from` so login can return them where they were trying to go —
    // an emailed deep link into a negotiation should survive a login.
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  if (requireRole && !requireRole.includes(role)) {
    return (
      <div className="responsive-container" style={{ paddingTop: 'var(--spacing-lg)' }}>
        <div className="notice notice-neutral">
          <div className="notice-body">
            <div className="notice-title">Not available to your role</div>
            Ask an owner or admin of your organization to make this change.
          </div>
        </div>
      </div>
    );
  }

  return children;
}
