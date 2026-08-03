// apps/web/src/App.jsx
//
// Migration shell. This exists so `npm run dev` can be confirmed booting
// against the real token set before any product UI is written; the
// router, auth provider and socket provider land in the next commits.

import ErrorBoundary from './components/ErrorBoundary.jsx';
import ThemeToggle from './components/ThemeToggle.jsx';

export default function App() {
  return (
    <ErrorBoundary>
      <div className="app-wrapper">
        <main className="app-main">
          <div className="responsive-container">
            <h1 className="heading-2">ProcureBot</h1>
            <p style={{ color: 'var(--color-text-secondary)' }}>
              Vite shell is running. Product UI lands in the next commits.
            </p>
            <ThemeToggle />
          </div>
        </main>
      </div>
    </ErrorBoundary>
  );
}
