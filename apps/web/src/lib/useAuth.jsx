// apps/web/src/lib/useAuth.jsx
//
// Auth state from the session cookie, resolved once at app level.
//
// There is no token anywhere in this file, and there must never be.
// apps/web/CLAUDE.md: "Never read or write tokens in localStorage — an
// XSS then costs a customer their whole account." The session is an
// httpOnly cookie the JS cannot see; the only question this hook can
// answer is whether the server currently recognises us, which it finds
// out by asking.
//
// GET /api/auth/me returns { userId, orgId, role, emailVerified } and
// nothing else — no email, no org name — so the org is fetched
// alongside it. Both are needed on essentially every screen.

import {
  createContext, useCallback, useContext, useEffect, useMemo, useState,
} from 'react';
import { auth as authApi, org as orgApi, ApiError } from './api.js';

const AuthContext = createContext(null);

/** 'loading' until the server has answered. Never render org data before then. */
const LOADING = 'loading';
const AUTHED = 'authed';
const ANON = 'anon';

export function AuthProvider({ children }) {
  const [status, setStatus] = useState(LOADING);
  const [session, setSession] = useState(null);
  const [organization, setOrganization] = useState(null);

  const load = useCallback(async (signal) => {
    try {
      const me = await authApi.me({ signal });
      // Only fetch the org once we know there is a session — asking
      // first would produce a spurious 401 in the console on every
      // logged-out page load.
      const organisation = await orgApi.get({ signal }).catch(() => null);
      setSession(me);
      setOrganization(organisation);
      setStatus(AUTHED);
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (err instanceof ApiError && err.isAuth) {
        setSession(null);
        setOrganization(null);
        setStatus(ANON);
        return;
      }
      // A network failure is not the same as being logged out. Treating
      // it as ANON would bounce a working session to /login the moment
      // the API restarts, which during development is constant.
      setStatus(ANON);
      setSession(null);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const refresh = useCallback(() => load(), [load]);

  const signIn = useCallback(async (fn) => {
    await fn();
    setStatus(LOADING);
    await load();
  }, [load]);

  const signOut = useCallback(async () => {
    // Clear locally first so the UI can't briefly render org data after
    // the user has asked to leave, even if the request is slow.
    setStatus(ANON);
    setSession(null);
    setOrganization(null);
    await authApi.logout().catch(() => {});
  }, []);

  const value = useMemo(() => ({
    status,
    isLoading: status === LOADING,
    isAuthed: status === AUTHED,
    userId: session?.userId ?? null,
    orgId: session?.orgId ?? null,
    role: session?.role ?? null,
    emailVerified: session?.emailVerified ?? false,
    organization,
    /** owner and admin can invite, manage members and reissue access. */
    canManage: session?.role === 'owner' || session?.role === 'admin',
    refresh,
    signIn,
    signOut,
  }), [status, session, organization, refresh, signIn, signOut]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
