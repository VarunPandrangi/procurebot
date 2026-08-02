// apps/api/sockets/rooms.js
//
// Two rooms per negotiation, not one filtered emit. Deriving both names
// here — and nowhere else — is what makes "the supplier can never
// receive a buyer-only event" a property of the room graph rather than a
// conditional inside every emit call that a future edit could drop.

export function buyerRoom(negotiationId) {
  return `neg:${negotiationId}:buyer`;
}

export function supplierRoom(negotiationId) {
  return `neg:${negotiationId}:supplier`;
}
