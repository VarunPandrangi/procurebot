import React, { useState } from "react";
import { BrowserRouter, Routes, Route, Link, useLocation } from "react-router-dom";
import NegotiationChat from "./pages/NegotiationChat";
import BuyerDashboard from "./pages/BuyerDashboard";
import NegotiationWizard from "./pages/NegotiationWizard";
import InteractiveBackground from "./components/InteractiveBackground";
import ThemeToggle from "./components/ThemeToggle";
import ErrorBoundary from "./components/ErrorBoundary";
import { ToastProvider } from "./components/Toast";
import ApiKeySettings, { getLLMConfig } from "./components/ApiKeySettings";
import "./theme.css";

function Navigation() {
  const location = useLocation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const llmConfig = getLLMConfig();

  const isActive = (path) => {
    if (path === '/' && location.pathname === '/') return true;
    if (path !== '/' && location.pathname.startsWith(path)) return true;
    return false;
  };

  return (
    <>
      <nav className="app-nav">
        <div className="nav-container">
          <div className="nav-brand">
            <svg className="nav-logo-svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l9 4.9V17L12 22l-9-4.9V7z" />
              <path d="M12 22V12" />
              <path d="M12 12L3 7" />
              <path d="M12 12l9-5" />
            </svg>
            <span className="nav-brand-text">ProcureBot</span>
          </div>

          <div className="nav-links">
            <Link
              to="/"
              className={`nav-link ${isActive('/') && location.pathname === '/' ? 'active' : ''}`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 2l9 4.9V17L12 22l-9-4.9V7z" />
              </svg>
              <span>New Negotiation</span>
            </Link>

            <Link
              to="/dashboard"
              className={`nav-link ${isActive('/dashboard') ? 'active' : ''}`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="7" height="7" />
                <rect x="14" y="3" width="7" height="7" />
                <rect x="14" y="14" width="7" height="7" />
                <rect x="3" y="14" width="7" height="7" />
              </svg>
              <span>Dashboard</span>
            </Link>
          </div>

          <div className="nav-actions">
            <button
              className={`nav-settings-btn ${llmConfig ? 'configured' : 'unconfigured'}`}
              onClick={() => setSettingsOpen(true)}
              title="AI Provider Settings"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
              </svg>
              {llmConfig && <span className="nav-settings-dot"></span>}
            </button>
            <ThemeToggle />
          </div>
        </div>
      </nav>
      <ApiKeySettings open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <BrowserRouter>
          <div className="app-wrapper">
            <InteractiveBackground />
            <Navigation />
            <main className="app-main">
              <Routes>
                <Route path="/" element={<NegotiationWizard />} />
                <Route path="/negotiation/:negotiationId" element={<NegotiationChat />} />
                <Route path="/dashboard" element={<BuyerDashboard />} />
                <Route path="/wizard" element={<NegotiationWizard />} />
              </Routes>
            </main>
          </div>
        </BrowserRouter>
      </ToastProvider>
    </ErrorBoundary>
  );
}

export default App;
