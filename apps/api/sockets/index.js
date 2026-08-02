// apps/api/sockets/index.js
//
// Authenticates the socket.io handshake with the SAME session resolution
// as HTTP (apps/api/CLAUDE.md: "Socket connections run the same
// resolution during the handshake"), via
// middleware/{buyerSession,supplierSession}.js#resolve*Session — the
// literal same functions the Express middleware calls, not a
// reimplementation, now that both take a plain cookie map instead of
// `req`. A socket that fails authentication is disconnected, not
// degraded to some read-only mode: `next(new Error(...))` in a
// middleware rejects the connection outright.
//
// Rooms are derived server-side from the resolved ctx, never from
// anything the client sends. A supplier socket has no negotiationId to
// send in the first place — it joins its own room straight from
// req.ctx.negotiationId, resolved by the cookie, exactly like every
// supplier HTTP route. A buyer socket sends a negotiationId to join, but
// it's verified against req.ctx.orgId with a scoped query before the
// join happens — sending someone else's negotiationId gets an error ack,
// never a room membership.

import { Server } from 'socket.io';
import { z } from 'zod';
import { eq, and, isNull } from 'drizzle-orm';
import { parseCookies } from '../lib/parseCookies.js';
import { resolveBuyerSession } from '../middleware/buyerSession.js';
import { resolveSupplierSession } from '../middleware/supplierSession.js';
import { withOrgContext } from '../db/client.js';
import { negotiations } from '../db/schema.js';
import { buyerRoom, supplierRoom } from './rooms.js';

const joinNegotiationSchema = z.object({ negotiationId: z.uuid() });

async function authenticateHandshake(socket) {
  const cookies = parseCookies(socket.handshake.headers.cookie || '');

  const buyer = await resolveBuyerSession(cookies);
  if (buyer) {
    return { audience: 'buyer', ctx: buyer.ctx };
  }

  const supplierCtx = await resolveSupplierSession(cookies);
  if (supplierCtx) {
    return { audience: 'supplier', ctx: supplierCtx };
  }

  return null;
}

function registerBuyerHandlers(socket) {
  socket.on('join_negotiation', async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const parsed = joinNegotiationSchema.safeParse(payload);
    if (!parsed.success) {
      return reply({ error: { code: 'VALIDATION_ERROR', message: 'negotiationId (uuid) is required.' } });
    }
    try {
      const [row] = await withOrgContext(socket.data.ctx.orgId, (tx) =>
        tx.select({ id: negotiations.id }).from(negotiations)
          .where(and(
            eq(negotiations.id, parsed.data.negotiationId),
            eq(negotiations.orgId, socket.data.ctx.orgId),
            isNull(negotiations.deletedAt),
          )),
      );
      if (!row) {
        // Same rule as HTTP: another org's negotiation is 404-shaped, not
        // 403-shaped — don't confirm or deny existence beyond "not joinable".
        return reply({ error: { code: 'NOT_FOUND', message: 'Negotiation not found.' } });
      }
      socket.join(buyerRoom(row.id));
      reply({ status: 'ok', room: buyerRoom(row.id) });
    } catch (err) {
      reply({ error: { code: 'INTERNAL_ERROR', message: 'Could not join negotiation.' } });
    }
  });
}

/**
 * Attaches a socket.io server to `httpServer` and returns the `Server`
 * instance. Caller (server.js) is responsible for storing it wherever
 * route handlers read it from (`app.locals.io`) to emit real-time
 * updates — this file only owns authentication and room membership.
 */
export function attachSocketServer(httpServer, { corsOrigin } = {}) {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigin || process.env.WEB_ORIGIN || 'http://localhost:5173',
      credentials: true,
    },
  });

  io.use((socket, next) => {
    authenticateHandshake(socket)
      .then((resolved) => {
        if (!resolved) return next(new Error('UNAUTHENTICATED'));
        socket.data.audience = resolved.audience;
        socket.data.ctx = resolved.ctx;
        next();
      })
      .catch(next);
  });

  io.on('connection', (socket) => {
    if (socket.data.audience === 'supplier') {
      // No client input at all — the room comes straight from the
      // session-resolved negotiationId.
      socket.join(supplierRoom(socket.data.ctx.negotiationId));
    } else {
      registerBuyerHandlers(socket);
    }
  });

  return io;
}
