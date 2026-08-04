// apps/web/src/components/NavBar.jsx
//
// The buyer shell's top bar. Reuses .app-nav/.nav-* from App.css, which
// were already correctly tokenised — nothing here introduces a new
// visual pattern, only real routes and a real sign-out.

import { Link, useLocation } from 'react-router-dom';
import ThemeToggle from './ThemeToggle.jsx';
import ConnectionIndicator from './ConnectionIndicator.jsx';
import { useAuth } from '../lib/useAuth.jsx';

function NavIcon({ path }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {path}
    </svg>
  );
}

export default function NavBar() {
  const location = useLocation();
  const { organization, signOut } = useAuth();

  const isActive = (path) => (path === '/' ? location.pathname === '/' : location.pathname.startsWith(path));

  return (
    <>
      <nav className="app-nav">
        <div className="nav-container">
          <Link to="/" className="nav-brand">
            <svg className="nav-logo-svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
            </svg>
            <span className="nav-brand-text">{organization?.name ?? 'ProcureBot'}</span>
          </Link>

          <div className="nav-links">
            <Link to="/" className={`nav-link${isActive('/') ? ' active' : ''}`}>
              <NavIcon path={<><rect x="3" y="3" width="7" height="9" /><rect x="14" y="3" width="7" height="5" /><rect x="14" y="12" width="7" height="9" /><rect x="3" y="16" width="7" height="5" /></>} />
              <span>Negotiations</span>
            </Link>
            <Link to="/negotiations/new" className={`nav-link${isActive('/negotiations/new') ? ' active' : ''}`}>
              <NavIcon path={<><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></>} />
              <span>New</span>
            </Link>
          </div>

          <div className="nav-actions">
            <ThemeToggle />
            <Link to="/settings" className={`nav-settings-btn${isActive('/settings') ? ' configured' : ''}`} aria-label="Settings">
              <NavIcon path={<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.6 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.6a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" /></>} />
            </Link>
            <button type="button" className="nav-settings-btn" onClick={signOut} aria-label="Sign out">
              <NavIcon path={<><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></>} />
            </button>
          </div>
        </div>
      </nav>
      <div className="responsive-container" style={{ paddingTop: 'var(--spacing-sm)' }}>
        <ConnectionIndicator />
      </div>
    </>
  );
}
