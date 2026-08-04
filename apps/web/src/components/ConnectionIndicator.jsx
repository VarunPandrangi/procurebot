// apps/web/src/components/ConnectionIndicator.jsx
//
// apps/web/CLAUDE.md: "A dropped connection needs a visible indicator
// and automatic retry — a buyer mid-negotiation must never be silently
// disconnected while the supplier keeps typing."
//
// Deliberately silent when the connection is healthy. An always-on
// "connected" badge is noise that trains people to stop reading the
// thing, which is exactly wrong for an indicator whose only job is to
// be noticed on the rare occasion it changes.

import { useSocket, LIVE, RETRYING, FAILED } from '../lib/socket.jsx';

export default function ConnectionIndicator() {
  const { status } = useSocket();

  if (status === LIVE) return null;

  const copy = {
    [RETRYING]: {
      text: 'Reconnecting — new messages may be delayed',
      className: 'notice-warning',
    },
    [FAILED]: {
      text: 'Live updates are off. Refresh to reconnect.',
      className: 'notice-error',
    },
  }[status];

  // 'connecting' on first load is not worth a banner; it resolves in
  // milliseconds and flashing a warning during normal startup is how an
  // indicator loses its meaning.
  if (!copy) return null;

  return (
    <div className={`notice ${copy.className}`} role="status" style={{ marginBottom: 'var(--spacing-sm)' }}>
      <div className="notice-body">{copy.text}</div>
    </div>
  );
}
