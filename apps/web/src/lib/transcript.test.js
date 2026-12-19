import { describe, expect, it } from 'vitest';
import { mergeMessage, readTranscript } from './transcript.js';

describe('message recovery', () => {
  it('reads past the first 200 and reconciles duplicate IDs across pages', async () => {
    const first = Array.from({ length: 200 }, (_, id) => ({ id }));
    const result = await readTranscript(({ offset }) => ({
      messages: offset === 0 ? first : [{ id: 199, content: 'edited' }, { id: 200 }],
    }));
    expect(result).toHaveLength(201);
    expect(result[199].content).toBe('edited');
    expect(result.at(-1).id).toBe(200);
  });

  it('accepts an early event and handles a duplicate acknowledgement', () => {
    const rows = mergeMessage(null, { id: 1, content: 'first' });
    expect(mergeMessage(rows, { id: 1, content: 'edited' })).toEqual([{ id: 1, content: 'edited' }]);
  });
});
