// Both APIs return messages in visibility order, oldest first.
export async function readTranscript(list) {
  const limit = 200;
  const messages = new Map();
  for (let offset = 0; ; offset += limit) {
    const page = await list({ limit, offset });
    for (const message of page.messages) messages.set(message.id, message);
    if (page.messages.length < limit) return [...messages.values()];
  }
}

export function mergeMessage(current, message) {
  if (!current) return [message];
  if (current.some((row) => row.id === message.id)) {
    return current.map((row) => row.id === message.id ? message : row);
  }
  return [...current, message];
}
