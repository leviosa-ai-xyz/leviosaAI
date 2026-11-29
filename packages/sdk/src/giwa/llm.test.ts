import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIntentParser, DEFAULT_MODELS } from './llm.js';

/**
 * These tests stub `fetch` and assert the request the parser builds and the
 * response it decodes, so a refactor can't silently break the wire shape.
 */

const E18 = '5600000000000000000000'; // 5,600원

function stubFetch(handler: (url: string, init: RequestInit) => unknown) {
  const spy = vi.fn(async (url: string, init: RequestInit) => {
    const body = handler(url, init);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => vi.unstubAllGlobals());

const CTX = { system: 'parse intents', history: [{ role: 'user' as const, text: 'hi' }] };
const INTENT_ARGS = { action: 'transfer', amountKrw: E18, recipient: '영희', confidence: 0.9 };

describe('createIntentParser', () => {
  it('rejects an empty key', () => {
    expect(() => createIntentParser({ provider: 'claude', apiKey: '' })).toThrow(/key/i);
  });

  it('defaults the model', () => {
    expect(createIntentParser({ provider: 'claude', apiKey: 'k' }).model).toBe(DEFAULT_MODELS.claude);
  });
});

describe('claude provider', () => {
  const answer = (intent: unknown) => ({
    stop_reason: 'end_turn',
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: JSON.stringify(intent) },
    ],
  });

  it('asks for structured output and reads it past the thinking block', async () => {
    const spy = stubFetch(() => answer(INTENT_ARGS));
    const parser = createIntentParser({ provider: 'claude', apiKey: 'sk-ant' });
    const result = await parser.parse('영희한테 5600원', CTX);

    const [url, init] = spy.mock.calls[0]!;
    expect(url).toContain('/v1/messages');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk-ant');
    const sent = JSON.parse(init.body as string);
    expect(sent.output_config.format.type).toBe('json_schema');
    expect(sent.output_config.effort).toBe('low');
    expect(sent.system).toBe('parse intents');
    expect(result.intent?.action).toBe('transfer');
    expect(result.intent?.amountKrw).toBe(E18);
  });

  it('sends nothing Claude Opus 5.5 answers with a 400', async () => {
    const spy = stubFetch(() => answer(INTENT_ARGS));
    await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    const sent = JSON.parse(spy.mock.calls[0]![1].body as string);
    expect(sent.thinking).toBeUndefined();
    expect(sent.tool_choice).toBeUndefined();
    expect(sent.temperature).toBeUndefined();
  });

  it('opts into server-side fallback on Anthropic\'s own API', async () => {
    const spy = stubFetch(() => answer(INTENT_ARGS));
    await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    const [, init] = spy.mock.calls[0]!;
    expect((init.headers as Record<string, string>)['anthropic-beta']).toBe('server-side-fallback-2026-07-01');
    expect(JSON.parse(init.body as string).fallbacks).toBe('default');
  });

  it('leaves fallback off behind a gateway and on models without it', async () => {
    const spy = stubFetch(() => answer(INTENT_ARGS));
    await createIntentParser({ provider: 'claude', apiKey: 'k', baseUrl: 'https://proxy.example' }).parse('x', CTX);
    await createIntentParser({ provider: 'claude', apiKey: 'k', model: 'claude-haiku-5-5' }).parse('x', CTX);
    for (const [, init] of spy.mock.calls) {
      expect(JSON.parse(init.body as string).fallbacks).toBeUndefined();
    }
  });

  it('leaves effort off for models that reject it', async () => {
    const spy = stubFetch(() => answer(INTENT_ARGS));
    await createIntentParser({ provider: 'claude', apiKey: 'k', model: 'claude-haiku-4-5' }).parse('x', CTX);
    expect(JSON.parse(spy.mock.calls[0]![1].body as string).output_config.effort).toBeUndefined();
  });

  it('returns null on a refusal, without throwing', async () => {
    stubFetch(() => ({ stop_reason: 'refusal', content: [] }));
    const result = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(result.intent).toBeNull();
    expect(result.error).toMatch(/declin/i);
  });

  it('treats a truncated reply as a failure rather than parsing half of it', async () => {
    stubFetch(() => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"action":"tra' }] }));
    const result = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(result.intent).toBeNull();
    expect(result.error).toMatch(/cut off/i);
  });

  it('returns null when the text is not JSON', async () => {
    stubFetch(() => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }));
    const result = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(result.intent).toBeNull();
    expect(result.error).toMatch(/json/i);
  });

  it('reports the usage and the model that answered, refusals included', async () => {
    const usage = { input_tokens: 2900, output_tokens: 310, cache_read_input_tokens: null, cache_creation_input_tokens: 0 };
    stubFetch(() => ({ ...answer(INTENT_ARGS), model: 'claude-opus-4-8', usage }));
    const result = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(result.model).toBe('claude-opus-4-8');
    expect(result.usage).toEqual({ inputTokens: 2900, outputTokens: 310, cacheReadTokens: 0, cacheWriteTokens: 0 });

    stubFetch(() => ({ stop_reason: 'refusal', content: [], usage }));
    const refused = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(refused.usage?.inputTokens).toBe(2900);
  });
});

describe('failure handling', () => {
  it('turns a non-200 into an error result, not a throw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429 })));
    const result = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(result.intent).toBeNull();
    expect(result.error).toContain('429');
  });

  it('rejects a schema-invalid parse', async () => {
    stubFetch(() => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ action: 'not_a_real_action' }) }] }));
    const result = await createIntentParser({ provider: 'claude', apiKey: 'k' }).parse('x', CTX);
    expect(result.intent).toBeNull();
    expect(result.error).toMatch(/schema/i);
  });
});

describe('browser guard', () => {
  it('refuses to hold a provider secret in a browser unless explicitly allowed', () => {
    const g = globalThis as { window?: unknown };
    g.window = { document: {} };
    try {
      expect(() => createIntentParser({ provider: 'claude', apiKey: 'sk' })).toThrow(/must run on a server/);
      expect(() => createIntentParser({ provider: 'claude', apiKey: 'sk', dangerouslyAllowBrowser: true })).not.toThrow();
    } finally {
      delete g.window;
    }
  });

  it('defaults Claude to the current Opus model', () => {
    expect(createIntentParser({ provider: 'claude', apiKey: 'k' }).model).toBe('claude-opus-5-5');
  });
});
