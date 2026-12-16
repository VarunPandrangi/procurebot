// apps/web/src/App.jsx
//
// Provider order, outside in: ErrorBoundary (catches everything below),
// ToastProvider (feedback needs to survive a route change), BrowserRouter
// (so useLocation/useNavigate exist for AuthProvider's redirect target),
// AuthProvider (resolves the session once), AppShell (reads auth to
// decide whether to open the socket at all — see SocketProvider's
// `enabled` prop, which exists specifically so an anonymous page never
// opens a connection the server can only reject).

import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';

import ErrorBoundary from './components/ErrorBoundary.jsx';
import { ToastProvider } from './components/Toast.jsx';
import { AuthProvider, useAuth } from './lib/useAuth.jsx';
import { SocketProvider } from './lib/socket.jsx';
import ProtectedRoute from './components/ProtectedRoute.jsx';
import NavBar from './components/NavBar.jsx';

import LoginPage from './pages/auth/LoginPage.jsx';
import SignupPage from './pages/auth/SignupPage.jsx';
import ForgotPasswordPage from './pages/auth/ForgotPasswordPage.jsx';
import VerifyEmailPage from './pages/auth/VerifyEmailPage.jsx';
import MagicLinkPage from './pages/auth/MagicLinkPage.jsx';
import AcceptInvitePage from './pages/auth/AcceptInvitePage.jsx';

import DashboardPage from './pages/DashboardPage.jsx';
import WizardPage from './pages/WizardPage.jsx';
import NegotiationPage from './pages/NegotiationPage.jsx';
import TranscriptPage from './pages/TranscriptPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';

import SupplierAccessPage from './pages/supplier/SupplierAccessPage.jsx';
import SupplierNegotiationPage from './pages/supplier/SupplierNegotiationPage.jsx';

function BuyerShell({ children }) {
  return (
    <SocketProvider enabled>
      <div className="app-wrapper">
        <NavBar />
        <main className="app-main">{children}</main>
      </div>
    </SocketProvider>
  );
}

/** Routes that need a session but nothing else the buyer shell provides. */
function Protected({ children }) {
  return (
    <ProtectedRoute>
      <BuyerShell>{children}</BuyerShell>
    </ProtectedRoute>
  );
}

function AnonymousRedirect() {
  // A signed-in visitor hitting /login lands on the dashboard instead of
  // a login form for an account they already have open.
  const { isLoading, isAuthed } = useAuth();
  if (isLoading) return null;
  if (isAuthed) return <Navigate to="/" replace />;
  return null;
}

export default function App() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <BrowserRouter>
          <AuthProvider>
            <Routes>
              {/* Supplier routes carry their own session (pb_supplier_session)
                  and must never see the buyer shell — no nav, no theme
                  toggle, no product name over the buying company's. */}
              <Route path="/s/:token" element={<SupplierAccessPage />} />
              <Route path="/s/negotiation" element={<SupplierNegotiationPage />} />

              <Route path="/login" element={<><AnonymousRedirect /><LoginPage /></>} />
              <Route path="/signup" element={<><AnonymousRedirect /><SignupPage /></>} />
              <Route path="/forgot-password" element={<><AnonymousRedirect /><ForgotPasswordPage /></>} />
              <Route path="/login/magic" element={<MagicLinkPage />} />
              <Route path="/verify-email" element={<VerifyEmailPage />} />
              {/* Public: the token in the URL is the credential, whether or
                  not the visitor happens to have a session open. */}
              <Route path="/invites/:token" element={<AcceptInvitePage />} />

              <Route path="/" element={<Protected><DashboardPage /></Protected>} />
              <Route path="/negotiations/new" element={<Protected><WizardPage /></Protected>} />
              <Route path="/negotiations/:id" element={<Protected><NegotiationPage /></Protected>} />
              <Route path="/negotiations/:id/transcript" element={<ProtectedRoute><TranscriptPage /></ProtectedRoute>} />
              <Route path="/settings" element={<Protected><SettingsPage /></Protected>} />

              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </AuthProvider>
        </BrowserRouter>
      </ToastProvider>
    </ErrorBoundary>
  );
}
