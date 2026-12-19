// apps/web/src/lib/socket.jsx
//
// One socket for the whole app, established at app level rather than per
// component. apps/web/CLAUDE.md: "Socket connection is established once
// at the app level, not per component. Components subscribe to events
// and must unsubscribe on unmount. A dropped connection needs a visible
// indicator and automatic retry — a buyer mid-negotiation must never be
// silently disconnected while the supplier keeps typing."
//
// Authentication is the handshake cookie and nothing else. The server
// (apps/api/sockets/index.js) resolves pb_session, then
// pb_supplier_session, and rejects the connection outright if neither
// works — there is no degraded read-only mode. So a failure with message
// UNAUTHENTICATED is terminal and retrying it forever would just hammer
// the server; every other failure is worth retrying.

import {
  createContext, useContext, useEffect, useMemo, useRef, useState,
} from 'react';
import { io } from 'socket.io-client';

const SocketContext = createContext(null);

export const CONNECTING = 'connecting';
export const LIVE = 'live';
export const RETRYING = 'retrying';
export const FAILED = 'failed';

/**
 * @param enabled  false for pages with no session (login, the supplier
 *                 code screen). Connecting there would guarantee an
 *                 UNAUTHENTICATED rejection on every page view.
 */
export function SocketProvider({ children, enabled = true }) {
  const [status, setStatus] = useState(enabled ? CONNECTING : FAILED);
  const socketRef = useRef(null);
  const [socket, setSocket] = useState(null);

  useEffect(() => {
    if (!enabled) {
      setStatus(FAILED);
      return undefined;
    }

    // Same-origin: the Vite proxy forwards /socket.io in dev, so no URL
    // is needed and none should be hardcoded.
    const s = io({
      withCredentials: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5000,
    });

    socketRef.current = s;
    setSocket(s);

    const onConnect = () => setStatus(LIVE);
    const onDisconnect = (reason) => {
      // An explicit server-side disconnect is not something to retry.
      setStatus(reason === 'io server disconnect' ? FAILED : RETRYING);
    };
    const onConnectError = (err) => {
      if (err?.message === 'UNAUTHENTICATED') {
        // Terminal: the cookie is missing or expired. Reconnecting
        // cannot fix it, and the auth layer will move the user.
        s.io.reconnection(false);
        setStatus(FAILED);
        return;
      }
      setStatus(RETRYING);
    };

    s.on('connect', onConnect);
    s.on('disconnect', onDisconnect);
    s.on('connect_error', onConnectError);

    return () => {
      s.off('connect', onConnect);
      s.off('disconnect', onDisconnect);
      s.off('connect_error', onConnectError);
      s.close();
      socketRef.current = null;
    };
  }, [enabled]);

  const value = useMemo(() => ({ socket, status }), [socket, status]);
  return <SocketContext.Provider value={value}>{children}</SocketContext.Provider>;
}

export function useSocket() {
  return useContext(SocketContext) ?? { socket: null, status: FAILED };
}

/**
 * Subscribe to one server event for the lifetime of a component.
 *
 * The handler is held in a ref so a caller can pass an inline arrow
 * without re-subscribing on every render — the usual way this kind of
 * hook silently ends up with a dozen duplicate listeners and fires a
 * handler once per render since mount.
 */
export function useSocketEvent(event, handler) {
  const { socket } = useSocket();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!socket) return undefined;
    const listener = (...args) => handlerRef.current?.(...args);
    socket.on(event, listener);
    return () => socket.off(event, listener);
  }, [socket, event]);
}

/**
 * Join a negotiation's BUYER room.
 *
 * The room name is never sent — the server derives it from the id after
 * checking the negotiation belongs to this org, and answers the ack with
 * an error otherwise. Supplier sockets must not call this: they are
 * auto-joined to their own room on connect and have no handler
 * registered for `join_negotiation`, so an ack would never arrive.
 *
 * @returns the join error, if the server refused.
 */
export function useNegotiationRoom(negotiationId, onJoined) {
  const { socket, status } = useSocket();
  const [joinError, setJoinError] = useState(null);

  useEffect(() => {
    if (!socket || !negotiationId || status !== LIVE) return undefined;

    let cancelled = false;
    setJoinError(null);
    socket.emit('join_negotiation', { negotiationId }, (ack) => {
      if (cancelled) return;
      if (ack?.error) setJoinError(ack.error);
      else onJoined?.();
    });

    return () => { cancelled = true; };
    // Re-joins after a reconnect, because `status` returns to LIVE and
    // socket.io rooms do not survive the underlying connection.
  }, [socket, negotiationId, status, onJoined]);

  return joinError;
}
