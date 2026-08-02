// apps/api/sockets/emit.js
//
// Broadcasts a newly-created message to the right room(s), applying the
// SAME audience predicate as db/queries/messages.js#listMessagesForAudience
// — a message that wouldn't appear in the supplier's REST message list
// must not appear over the socket either. Today every message created
// through routes/buyer/messages.js and routes/supplier/negotiation.js is
// role 'buyer' or 'supplier' with isPending: false, so the supplier
// condition is always trivially true for them; this still checks it
// explicitly rather than assuming, so a future bot-authored pending
// message (the negotiation engine's own work) is correct here for free
// instead of silently leaking the moment it starts being created.

import { buyerRoom, supplierRoom } from './rooms.js';

export function emitNewMessage(io, message) {
  if (!io) return; // no-op when no socket server is attached (e.g. under test)
  io.to(buyerRoom(message.negotiationId)).emit('message', message);
  const supplierVisible = !(message.role === 'bot' && message.isPending)
    && new Date(message.visibleAt) <= new Date();
  if (supplierVisible) {
    io.to(supplierRoom(message.negotiationId)).emit('message', message);
  }
}
