/**
 * Provider-agnostic intent parsing.
 *
 * The whole integration promise of this SDK is "one LLM key + one RPC and you're
 * wired to the wallet". This file is the LLM half: a single {@link IntentParser}
 * interface, answered by Claude. A wallet team supplies a key; nothing else in
 * the pipeline changes.
 *
 * Claude is called over raw `fetch`, not its official SDK. That keeps this
 * package dependency-free (no `@anthropic-ai/sdk` in the install tree) and means
 * the same code runs in a browser, an edge worker, or Node. The cost is that the
 * adapter owns the request shape — which is the point of keeping it here.
 *
 * Accuracy is held by the schema, not the prose: the model must return a
 * single structured object matching {@link IntentJsonSchema}, and the result is
 * validated with {@link safeParseIntent} before it leaves this module. The model
 * fills a typed form; it never emits an address, an amount unit, or calldata.
 */
import { IntentJsonSchema, safeParseIntent, type Intent } from './intent.js';

/** Which model family to parse with. Claude is the only one. */
export type LlmProviderName = 'claude';

/**
 * The one thing a wallet integrator configures. `provider` + `apiKey` is the
 * minimum; everything else has a sensible default.
 */
export interface LlmConfig {
  provider: LlmProviderName;
  apiKey: string;
  /** Overrides {@link DEFAULT_MODELS}. */
  model?: string;
  /** Overrides the provider's default endpoint (a proxy or gateway). */
  baseUrl?: string;
  /** Per-request timeout. Default 20s — a parse that hangs blocks the chat. */
  timeoutMs?: number;
  /**
   * The provider key is a server secret. In a browser it would be visible to
   * every user, so `createIntentParser` refuses to run there unless you set
   * this — e.g. for a local prototype, or when `baseUrl` points at your own
   * proxy that holds the real key.
   */
  dangerouslyAllowBrowser?: boolean;
}

/**
 * Default model per provider, current as of 2026-10.
 *
 * Claude uses Opus 5.5 — the parse is a short classification, but correctness on
 * the amount/recipient slots is what the on-chain guard trusts, so the most
 * capable model is the right default. For lower latency and cost, pass
 * `model: 'claude-haiku-5-5'` (or `'claude-sonnet-5-5'`).
 */
export const DEFAULT_MODELS: Record<LlmProviderName, string> = {
  claude: 'claude-opus-5-5',
};

export interface ParseContext {
  /**
   * The system prompt. Provided by the caller so the demo's Korean,
   * persona-aware prompt and a generic integration prompt can share one parser.
   */
  system: string;
  /** Recent turns, oldest first. Truncated by the caller. */
  history?: readonly { role: 'user' | 'assistant'; text: string }[];
}

export interface ParseResult {
  /** Null when the model declined or returned something the schema rejects. */
  intent: Intent | null;
  /** Which model actually answered, for telemetry. */
  model: string;
  /** Set when the parse failed — the reason, for logging and fallback. */
  error?: string;
  /** What the call used, whenever the provider answered: a refusal is billed too. */
  usage?: TokenUsage;
}

/** Token counts for one call, as the provider reports them. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * A natural-language message to a validated {@link Intent}.
 *
 * The contract is deliberately narrow: text in, structured intent out, never a
 * throw for a *model* failure (network/timeouts/refusals/schema mismatches all
 * come back as `{ intent: null, error }` so the caller can fall back). It throws
 * only for programmer error — a missing key.
 */
export interface IntentParser {
  readonly provider: LlmProviderName;
  readonly model: string;
  parse(message: string, ctx: ParseContext): Promise<ParseResult>;
}

export class MissingKeyError extends Error {
  constructor(provider: LlmProviderName) {
    super(`No API key configured for the "${provider}" intent parser.`);
    this.name = 'MissingKeyError';
  }
}

/** Thrown when a provider secret would be used in a browser. See `dangerouslyAllowBrowser`. */
export class BrowserKeyError extends Error {
  constructor() {
    super(
      'createIntentParser holds an LLM provider secret and must run on a server. ' +
        'Set dangerouslyAllowBrowser only for local prototypes or behind your own key-holding proxy.',
    );
    this.name = 'BrowserKeyError';
  }
}

/**
 * Builds the parser for a config. This is the one function a wallet integration
 * calls: `createIntentParser({ provider: 'claude', apiKey })`.
 */
export function createIntentParser(config: LlmConfig): IntentParser {
  if (!config.apiKey) throw new MissingKeyError(config.provider);
  const inBrowser = typeof window !== 'undefined' && typeof (window as { document?: unknown }).document !== 'undefined';
  if (inBrowser && !config.dangerouslyAllowBrowser) throw new BrowserKeyError();
  const model = config.model ?? DEFAULT_MODELS[config.provider];
  const timeoutMs = config.timeoutMs ?? 20_000;

  switch (config.provider) {
    case 'claude':
      return new ClaudeParser(config.apiKey, model, timeoutMs, config.baseUrl);
    default: {
      // Exhaustiveness: a new provider added to the union without a case here
      // fails the type-check rather than silently returning undefined.
      const never: never = config.provider;
      throw new Error(`Unknown LLM provider: ${String(never)}`);
    }
  }
}

// --- shared helpers --------------------------------------------------------

/** Validates the model's tool arguments and normalises to a ParseResult. */
function validate(model: string, input: unknown): ParseResult {
  const parsed = safeParseIntent(input);
  if (!parsed.ok) return { intent: null, model, error: `schema mismatch: ${parsed.error}` };
  return { intent: parsed.intent, model };
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ ok: true; json: unknown } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `${res.status} ${text.slice(0, 200)}` };
    }
    return { ok: true, json: await res.json() };
  } catch (e) {
    const reason = e instanceof Error ? (e.name === 'AbortError' ? 'timeout' : e.message) : String(e);
    return { ok: false, error: reason };
  } finally {
    clearTimeout(timer);
  }
}

// --- Claude (Anthropic Messages API) --------------------------------------

/**
 * Reads the intent back as structured output, validated against the schema.
 *
 * Claude Opus 5.5 answers `thinking: { type: 'disabled' }` and a forced
 * `tool_choice` with a 400, so neither is sent. `output_config.format` gives the
 * same guarantee, JSON rather than prose to scrape, on every current model.
 * Thinking stays on, so effort is what keeps a one-line parse quick, and
 * `max_tokens` leaves room for it.
 */
class ClaudeParser implements IntentParser {
  readonly provider = 'claude' as const;
  readonly #fallbacks: boolean;
  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly timeoutMs: number,
    baseUrl?: string,
  ) {
    // Server-side fallback exists on Anthropic's own API, not behind a gateway.
    this.#fallbacks = baseUrl === undefined && /^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(model);
    this.baseUrl = baseUrl ?? 'https://api.anthropic.com';
  }
  private readonly baseUrl: string;

  async parse(message: string, ctx: ParseContext): Promise<ParseResult> {
    const messages = [
      ...(ctx.history ?? []).map((t) => ({ role: t.role, content: t.text })),
      { role: 'user' as const, content: message },
    ];
    const res = await postJson(
      `${this.baseUrl}/v1/messages`,
      {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        ...(this.#fallbacks ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
      },
      {
        model: this.model,
        max_tokens: 4096,
        system: ctx.system,
        output_config: {
          // Older models reject effort; they still return the schema.
          ...(/^claude-(haiku-4|sonnet-4-5|3)/.test(this.model) ? {} : { effort: 'low' }),
          format: { type: 'json_schema', schema: IntentJsonSchema },
        },
        ...(this.#fallbacks ? { fallbacks: 'default' } : {}),
        messages,
      },
      this.timeoutMs,
    );
    if (!res.ok) return { intent: null, model: this.model, error: res.error };

    const body = res.json as {
      model?: string;
      stop_reason?: string;
      content?: { type: string; text?: string }[];
      usage?: ClaudeUsage;
    };
    // A fallback answers as another model, which bills at its own rates.
    const model = body.model ?? this.model;
    const usage = body.usage ? { usage: tokenUsage(body.usage) } : {};
    if (body.stop_reason === 'refusal') return { intent: null, model, error: 'model declined', ...usage };
    if (body.stop_reason === 'max_tokens') return { intent: null, model, error: 'output cut off', ...usage };
    // Thinking blocks come first, so find the text by type rather than position.
    const text = body.content?.find((b) => b.type === 'text')?.text;
    if (!text) return { intent: null, model, error: 'no structured output', ...usage };
    try {
      return { ...validate(model, JSON.parse(text)), ...usage };
    } catch {
      return { intent: null, model, error: 'output was not JSON', ...usage };
    }
  }
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

function tokenUsage(usage: ClaudeUsage): TokenUsage {
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}
