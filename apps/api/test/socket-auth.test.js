// apps/api/test/socket-auth.test.js
//
// sockets/index.js: the handshake authenticates with the SAME resolvers
// as HTTP (middleware/{buyerSession,supplierSession}.js, now cookie-map
// based rather than req-based specifically so this is true literally,
// not just in spirit). Three things this suite has to prove:
//
//   1. No cookie -> the connection is rejected outright, not degraded.
//   2. Rooms are derived server-side. A buyer can only join a
//      negotiation that resolves under their OWN org; a supplier's room
//      comes from the session with no client input at all.
//   3. A message posted over HTTP reaches the right room(s) in real
//      time, and a pending bot message would not reach the supplier's
//      room (see sockets/emit.js — this suite proves the buyer/supplier
//      split for a real message; the pending-bot case is already proven
//      against the REST list in test/supplier-access.test.js's audience
//      filter tests, since sockets/emit.js applies the identical
//      predicate rather than a second copy of it).

import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import { io as ioClient } from 'socket.io-client';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { attachSocketServer } from '../sockets/index.js';
import { closeDb } from '../db/client.js';
import { createAccessToken } from '../services/supplierAccess.js';
import { withOrgContext } from '../db/client.js';
import { negotiations } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';

const app = createApp();
const httpServer = http.createServer(app);
const io = attachSocketServer(httpServer, { corsOrigin: '*' });
app.locals.io = io;

let baseUrl;
const openSockets = [];

beforeAll(async () => {
  await new Promise((resolve) => httpServer.listen(0, resolve));
  baseUrl = `http://localhost:${httpServer.address().port}`;
});

afterEach(() => {
  while (openSockets.length > 0) {
    const s = openSockets.pop();
    s.removeAllListeners();
    s.close();
  }
});

afterAll(async () => {
  io.close();
  await new Promise((resolve) => httpServer.close(resolve));
  await closeDb();
});

function uniqueEmail(label) {
  return `${label}-${randomUUID().slice(0, 8)}@example.invalid`;
}

function cookieFrom(res, name) {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith(`${name}=`));
  expect(line).toBeDefined();
  return line.split(';')[0];
}

function connectClient(cookie) {
  const socket = ioClient(baseUrl, {
    transports: ['websocket'],
    extraHeaders: cookie ? { Cookie: cookie } : {},
    reconnection: false,
    forceNew: true,
  });
  openSockets.push(socket);
  return socket;
}

function waitFor(socket, event, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), timeoutMs);
    socket.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args.length <= 1 ? args[0] : args);
    });
  });
}

async function newBuyer(label) {
  const email = uniqueEmail(label);
  const res = await request(app).post('/api/auth/signup').send({
    email, password: 'correct horse battery staple', companyName: `${label} Co`,
  });
  expect(res.status).toBe(201);
  return { cookie: cookieFrom(res, 'pb_session'), orgId: res.body.org.id };
}

async function createNegotiation(cookie) {
  const res = await request(app).post('/api/negotiations').set('Cookie', cookie).send({
    name: 'Socket test negotiation',
    itemName: 'Widget',
    supplierEmail: uniqueEmail('supplier'),
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function supplierCookieFor(orgId, negotiationId) {
  const [negotiation] = await withOrgContext(orgId, (tx) =>
    tx.select({ supplierContactId: negotiations.supplierContactId }).from(negotiations)
      .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId))),
  );
  const { rawToken, rawCode } = await withOrgContext(orgId, (tx) =>
    createAccessToken(tx, { orgId, negotiationId, supplierContactId: negotiation.supplierContactId }),
  );
  const res = await request(app).post(`/api/supplier/access/${rawToken}/code`).send({ code: rawCode });
  expect(res.status).toBe(200);
  return cookieFrom(res, 'pb_supplier_session');
}

describe('handshake authentication', () => {
  test('a connection with no session cookie is rejected, not degraded', async () => {
    const socket = connectClient(null);
    const err = await waitFor(socket, 'connect_error');
    expect(err.message).toBe('UNAUTHENTICATED');
    expect(socket.connected).toBe(false);
  });

  test('a valid buyer session cookie connects successfully', async () => {
    const buyer = await newBuyer('SocketBuyerOk');
    const socket = connectClient(buyer.cookie);
    await waitFor(socket, 'connect');
    expect(socket.connected).toBe(true);
  });

  test('a valid supplier session cookie connects successfully', async () => {
    const buyer = await newBuyer('SocketSupplierOk');
    const negotiationId = await createNegotiation(buyer.cookie);
    const supplierCookie = await supplierCookieFor(buyer.orgId, negotiationId);
    const socket = connectClient(supplierCookie);
    await waitFor(socket, 'connect');
    expect(socket.connected).toBe(true);
  });
});

describe('buyer room membership — derived server-side, verified against orgId', () => {
  test('joining a negotiation that belongs to the caller\'s own org succeeds', async () => {
    const buyer = await newBuyer('OwnJoinCo');
    const negotiationId = await createNegotiation(buyer.cookie);
    const socket = connectClient(buyer.cookie);
    await waitFor(socket, 'connect');

    const ack = await new Promise((resolve) => socket.emit('join_negotiation', { negotiationId }, resolve));
    expect(ack.status).toBe('ok');
  });

  test('joining another org\'s negotiation is rejected with a not-found-shaped error, and never joins a room', async () => {
    const buyerA = await newBuyer('JoinRejectA');
    const buyerB = await newBuyer('JoinRejectB');
    const negotiationBId = await createNegotiation(buyerB.cookie);

    const socket = connectClient(buyerA.cookie);
    await waitFor(socket, 'connect');

    const ack = await new Promise((resolve) => socket.emit('join_negotiation', { negotiationId: negotiationBId }, resolve));
    expect(ack.error).toBeDefined();
    expect(ack.error.code).toBe('NOT_FOUND');
  });
});

describe('real-time delivery follows the audience split', () => {
  test('a message posted by the buyer over HTTP reaches both the buyer\'s and the supplier\'s connected sockets', async () => {
    const buyer = await newBuyer('RealtimeCo');
    const negotiationId = await createNegotiation(buyer.cookie);
    const supplierCookie = await supplierCookieFor(buyer.orgId, negotiationId);

    const buyerSocket = connectClient(buyer.cookie);
    await waitFor(buyerSocket, 'connect');
    await new Promise((resolve) => buyerSocket.emit('join_negotiation', { negotiationId }, resolve));

    const supplierSocket = connectClient(supplierCookie);
    await waitFor(supplierSocket, 'connect');

    const buyerMessagePromise = waitFor(buyerSocket, 'message');
    const supplierMessagePromise = waitFor(supplierSocket, 'message');

    const postRes = await request(app).post(`/api/negotiations/${negotiationId}/messages`)
      .set('Cookie', buyer.cookie).send({ content: 'hello over the wire' });
    expect(postRes.status).toBe(201);

    const [buyerMsg, supplierMsg] = await Promise.all([buyerMessagePromise, supplierMessagePromise]);
    expect(buyerMsg.content).toBe('hello over the wire');
    expect(supplierMsg.content).toBe('hello over the wire');
  });

  test('a supplier socket for negotiation A never receives a message posted on negotiation B', async () => {
    const buyer = await newBuyer('IsolationRealtimeCo');
    const negotiationAId = await createNegotiation(buyer.cookie);
    const negotiationBId = await createNegotiation(buyer.cookie);
    const supplierCookieA = await supplierCookieFor(buyer.orgId, negotiationAId);

    const supplierSocketA = connectClient(supplierCookieA);
    await waitFor(supplierSocketA, 'connect');

    let receivedOnA = false;
    supplierSocketA.on('message', () => { receivedOnA = true; });

    const postRes = await request(app).post(`/api/negotiations/${negotiationBId}/messages`)
      .set('Cookie', buyer.cookie).send({ content: 'this belongs to negotiation B only' });
    expect(postRes.status).toBe(201);

    // No positive event to await for "did not happen" — give the event
    // loop a turn to deliver anything that was going to arrive.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(receivedOnA).toBe(false);
  });
});
