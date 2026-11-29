import type { ActionCard, GenerateResult, Suggestion } from './types.js';

/** One frame of `POST /api/generate/stream`. */
export type StreamEvent =
  | { type: 'chunk'; text: string }
  | { type: 'action'; result: GenerateResult }
  | { type: 'done'; actionCards?: ActionCard[]; suggestedActions?: Suggestion[] }
  | { type: 'error'; error: string };

/**
 * Server-Sent Events over a fetch body. `EventSource` can't POST, so the frames
 * are split by hand: `data: {json}` lines, a partial last line carried over to
 * the next read.
 */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const ev = parseLine(line);
        if (ev) yield ev;
      }
    }
    const tail = parseLine(buffer);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function parseLine(line: string): StreamEvent | null {
  if (!line.startsWith('data: ')) return null;
  const json = line.slice(6).trim();
  if (!json) return null;
  try {
    const ev = JSON.parse(json) as { type?: string };
    if (ev.type === 'chunk' || ev.type === 'action' || ev.type === 'done' || ev.type === 'error') return ev as StreamEvent;
  } catch {
    // A malformed frame is skipped rather than failing the whole reply.
  }
  return null;
}
