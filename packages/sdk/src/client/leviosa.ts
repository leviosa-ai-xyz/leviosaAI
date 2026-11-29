import { encodeFunctionData, erc20Abi, hashTypedData } from 'viem';
import { CANONICAL_USDC, HYPERCORE_BRIDGE2, MERKL_DISTRIBUTORS, TRUSTED_7702_DELEGATES, assertAllowed, assertHyperCoreSystemAddress, assertTrustedDelegate } from './guards.js';
import { LeviosaError, isUserRejection } from './errors.js';
import { checkPolicy, needsPrices, type ClientPolicy, type UsdPrices } from './policy.js';
import { messages, type Locale, type Messages } from './messages.js';
import { memoryTokenStore } from './tokenStore.js';
import type { LeviosaSigner, TransactionRequest } from './signer.js';
import { readEvents } from './stream.js';
import { toTurn } from './turn.js';
import { Conversation, type ConversationOptions } from './conversation.js';
import { Hyperliquid, HYPERLIQUID_API, actionHash, agentTypedData, buildXyzOrderAction } from './hyperliquid.js';
import type {
  Action,
  Address,
  AuthorizationRequest,
  Balances,
  Bridge2DepositAction,
  FusionDepositAction,
  FusionDepositData,
  HyperCoreDepositAction,
  MerklClaimAction,
  MerklClaimData,
  ExecutionResult,
  ExecutionStatus,
  GenerateResult,
  Hex,
  HistoryTurn,
  PerpOrderAction,
  PerpPosition,
  PerpWithdrawAction,
  QuoteSummary,
  XyzCancelAction,
  XyzOrderAction,
  XyzSendAssetAction,
  SignedAuthorization,
  SupertxAction,
  SupertxQuoteResponse,
  SupertxStatusResponse,
  Turn,
  TypedDataPayload,
} from './types.js';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

/** The production Leviosa API. `apiUrl` is an origin only — the SDK adds `/api` itself. */
export const LEVIOSA_API_URL = 'https://sdk-api.leviosaai.com';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;

/** Submissions that move funds or place orders: sent with an `Idempotency-Key`. */
type SubmitPath =
  | '/supertx/execute'
  | '/fusion/bridge-deposit/execute'
  | '/hypercore/order-submit'
  | '/hypercore/leverage-submit'
  | '/hypercore/withdraw-submit'
  | '/hypercore/send-asset-submit';

function newKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/** `Retry-After` is seconds or an HTTP date. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const sec = Number(header);
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}
const MEE_EXPLORER = 'https://meescan.biconomy.io/details/';

/** Where the session token lives. Default: memory only. */
export interface TokenStore {
  get(): { address: string; token: string } | null;
  set(value: { address: string; token: string } | null): void;
}

export interface LeviosaConfig {
  /**
   * Origin of the Leviosa API — no `/api` suffix, the SDK adds it. Default
   * {@link LEVIOSA_API_URL} (`https://sdk-api.leviosaai.com`).
   */
  apiUrl?: string;
  /** Per-request timeout, ms (time to the response headers). Default 30 000. */
  timeoutMs?: number;
  /**
   * Retries for reads (and for idempotent submissions) on network errors,
   * timeouts, 429 and 5xx — with exponential backoff that honours
   * `Retry-After`. Default 2.
   */
  retries?: number;
  /**
   * Your publishable partner key (`pk_live_…` / `pk_test_…`). It identifies
   * the wallet to the API — rate limits, per-partner policy, allowed origins.
   * It is not a secret and grants no access by itself: every user action
   * still needs the user's own sign-in and signatures. Never ship an `sk_` key.
   */
  apiKey?: string;
  /** The user's wallet. Optional — chat works without one; execution does not. */
  signer?: LeviosaSigner | null;
  /** Chain the user is "on" when a request doesn't name one. Default Base (8453). */
  chainId?: number;
  /** Partner-side limits checked before anything is offered for signature. */
  policy?: ClientPolicy;
  tokenStore?: TokenStore;
  /** Custom fetch (tests, React Native polyfills). */
  fetch?: typeof fetch;
  /** Host sent with sign-in; defaults to `location.host` in browsers. */
  domain?: string;
  /** Hyperliquid API, for stock/index perps signed client-side. Default mainnet. */
  hyperliquidUrl?: string;
  /** Language of the messages the SDK writes itself (policy refusals, errors). Default 'en'. */
  locale?: Locale;
  /**
   * EIP-7702 delegates this wallet will sign an authorization for. Default:
   * Biconomy Nexus only. A request for anything else fails with `UNSAFE_REQUEST`.
   */
  trustedDelegates?: readonly string[];
}

export interface AskOptions {
  /** Earlier turns, oldest first. `Conversation` manages this for you. */
  history?: HistoryTurn[];
  /** Streamed text as it arrives (informational answers stream; actions don't). */
  onText?: (delta: string, full: string) => void;
  signal?: AbortSignal;
}

export interface ExecuteOptions {
  /**
   * Shown the action before anything is signed. Return `false` to stop —
   * nothing is signed and the call rejects with `NOT_CONFIRMED`. Omit it only
   * when the confirmation already happened in your UI.
   */
  confirm?: (action: Action) => boolean | Promise<boolean>;
  onStatus?: (status: ExecutionStatus) => void;
  /** Context for the sentence when `execute` is given text. */
  history?: HistoryTurn[];
  /** Poll the SuperTx until it settles (default). `false` returns once submitted. */
  wait?: boolean;
  /** Status poll timeout, ms. Default 4 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

type Listener = (e: { type: 'executed'; action: Action; result: ExecutionResult } | { type: 'signer'; address: Address | null }) => void;

// The token is `base64url(payload).base64url(hmac)` — two parts, not a JWT.
function tokenExp(token: string): number | null {
  try {
    const b64 = (token.split('.')[0] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as { exp?: unknown };
    return typeof json.exp === 'number' ? json.exp : null;
  } catch {
    return null;
  }
}

/** Biconomy expects v as 27/28; some signers return 0/1. */
function normalizeV(sig: string): string {
  if (sig.length < 132) return sig;
  const v = sig.slice(-2).toLowerCase();
  if (v === '00') return sig.slice(0, -2) + '1b';
  if (v === '01') return sig.slice(0, -2) + '1c';
  return sig;
}

function splitSig(sig: string): { r: string; s: string; v: number } {
  const h = sig.startsWith('0x') ? sig.slice(2) : sig;
  let v = h.length >= 130 ? parseInt(h.slice(128, 130), 16) : 27;
  if (v < 27) v += 27;
  return { r: `0x${h.slice(0, 64)}`, s: `0x${h.slice(64, 128)}`, v };
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new LeviosaError('ABORTED', 'aborted'));
    }, { once: true });
  });

/**
 * The Leviosa client.
 *
 * ```ts
 * const lv = new Leviosa({ apiUrl, signer: fromViemAccount(account) });
 * const res = await lv.execute('Send 10 USDC to Arbitrum', {
 *   confirm: (action) => ui.confirm(action.title),
 * });
 * ```
 *
 * Natural language goes to the Leviosa API, which classifies intent behind
 * deterministic interceptors and builds calldata only from whitelisted ABIs.
 * Nothing executes without a signature from `signer`, and nothing is offered
 * for signature without passing `policy` and `confirm` first.
 */
export class Leviosa {
  readonly apiUrl: string;
  readonly chainId: number;
  readonly policy: ClientPolicy | undefined;
  /** Language of SDK-written messages; can be changed at any time. */
  locale: Locale;
  private readonly trustedDelegates: readonly string[];
  private signer: LeviosaSigner | null;
  private readonly tokens: TokenStore;
  private readonly fetchImpl: typeof fetch;
  private readonly domain: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly retries: number;
  /**
   * One idempotency key per action, kept until the action succeeds: re-running
   * an action after `SUBMIT_UNKNOWN` reuses it, so the backend returns the
   * first submission's result instead of executing a second time.
   */
  private readonly submitKeys = new Map<string, string>();
  private signingIn: Promise<string> | null = null;
  private cachedBalances: { address: string; at: number; data: Balances } | null = null;
  private readonly listeners = new Set<Listener>();
  /** Direct Hyperliquid access (xyz markets, open orders, L1 action submission). */
  readonly hyperliquid: Hyperliquid;

  constructor(config: LeviosaConfig = {}) {
    const apiUrl = (config.apiUrl ?? LEVIOSA_API_URL).trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]+/i.test(apiUrl)) throw new LeviosaError('CONFIG', `apiUrl must be an http(s) origin, got "${apiUrl}".`);
    if (/\/api$/i.test(apiUrl)) {
      throw new LeviosaError('CONFIG', `apiUrl is the origin only (e.g. ${LEVIOSA_API_URL}) — the SDK adds /api itself.`);
    }
    const key = config.apiKey?.trim();
    if (key && /^sk_/i.test(key)) {
      throw new LeviosaError('CONFIG', 'A secret key (sk_…) must never be used in a client. Use your publishable key (pk_…).');
    }
    if (key && !/^pk_(live|test)_[A-Za-z0-9]+$/.test(key)) {
      throw new LeviosaError('CONFIG', 'apiKey must be a publishable key: pk_live_… or pk_test_….');
    }
    this.apiKey = key || undefined;
    this.apiUrl = apiUrl;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retries = Math.max(0, config.retries ?? DEFAULT_RETRIES);
    this.chainId = config.chainId ?? 8453;
    this.policy = config.policy;
    this.signer = config.signer ?? null;
    this.tokens = config.tokenStore ?? memoryTokenStore();
    this.locale = config.locale ?? 'en';
    this.trustedDelegates = config.trustedDelegates ?? TRUSTED_7702_DELEGATES;
    this.fetchImpl = config.fetch ?? ((...a) => globalThis.fetch(...a));
    this.domain = config.domain;
    this.hyperliquid = new Hyperliquid(this.fetchImpl, (config.hyperliquidUrl ?? HYPERLIQUID_API).replace(/\/+$/, ''), () => this.t, this.timeoutMs);
  }

  private get t(): Messages {
    return messages(this.locale);
  }

  /* ---- identity ------------------------------------------------------- */

  get address(): Address | null {
    return this.signer?.address ?? null;
  }

  /** Swap the wallet (login, logout, account switch). The previous session is dropped. */
  setSigner(signer: LeviosaSigner | null): void {
    const prev = this.signer?.address?.toLowerCase();
    this.signer = signer;
    if (prev !== signer?.address?.toLowerCase()) {
      this.tokens.set(null);
      this.cachedBalances = null;
      this.emit({ type: 'signer', address: signer?.address ?? null });
    }
  }

  /**
   * Sign in: nonce → wallet signature → session token. Called automatically
   * before the first request that needs it; call it yourself to prompt for the
   * signature at a moment of your choosing.
   */
  async connect(): Promise<void> {
    await this.token(true);
  }

  disconnect(): void {
    this.tokens.set(null);
  }

  get connected(): boolean {
    const t = this.tokens.get();
    return !!t && !!this.signer && t.address === this.signer.address.toLowerCase() && (tokenExp(t.token) ?? 0) > Date.now() / 1000 + 30;
  }

  private async token(required: boolean, signal?: AbortSignal): Promise<string | null> {
    const signer = this.signer;
    if (!signer) {
      if (required) throw new LeviosaError('NO_SIGNER', this.t.noSigner);
      return null;
    }
    if (this.connected) return this.tokens.get()!.token;
    this.signingIn ??= this.signIn(signer, signal).finally(() => (this.signingIn = null));
    try {
      return await this.signingIn;
    } catch (e) {
      if (required) throw e;
      return null;
    }
  }

  private async signIn(signer: LeviosaSigner, signal?: AbortSignal): Promise<string> {
    const domain = this.domain ?? (typeof location !== 'undefined' ? location.host : 'leviosa-sdk');
    const nonce = await this.request<{ message?: string; error?: string }>('POST', '/auth/nonce', { address: signer.address, domain }, { auth: false, signal });
    if (!nonce.message) throw new LeviosaError('AUTH_FAILED', nonce.error ?? this.t.signInFailed);
    let signature: Hex;
    try {
      signature = await signer.signMessage(nonce.message);
    } catch (e) {
      throw isUserRejection(e)
        ? new LeviosaError('USER_REJECTED', this.t.signInRejected)
        : new LeviosaError('SIGNER_ERROR', this.t.signerError(e instanceof Error ? e.message : String(e)), { cause: e });
    }
    const verify = await this.request<{ token?: string; error?: string }>('POST', '/auth/verify', { address: signer.address, message: nonce.message, signature }, { auth: false, signal });
    if (!verify.token) throw new LeviosaError('AUTH_FAILED', verify.error ?? this.t.signInFailed);
    this.tokens.set({ address: signer.address.toLowerCase(), token: verify.token });
    return verify.token;
  }

  /* ---- transport ------------------------------------------------------ */

  /**
   * One HTTP call. `timeoutMs` bounds the wait for the response headers; a
   * stream body (`ask`) keeps flowing after that, and stays cancellable
   * through the caller's `signal`.
   */
  private async raw(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    token: string | null,
    signal?: AbortSignal,
    idempotencyKey?: string,
  ): Promise<Response> {
    if (signal?.aborted) throw new LeviosaError('ABORTED', 'aborted');
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (this.apiKey) headers['X-Leviosa-Key'] = this.apiKey;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, this.timeoutMs);
    signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}/api${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (signal?.aborted) throw new LeviosaError('ABORTED', 'aborted');
      if (timedOut) throw new LeviosaError('REQUEST_TIMEOUT', this.t.requestTimeout(path), { path, timeoutMs: this.timeoutMs });
      throw new LeviosaError('NETWORK', this.t.unreachable(this.apiUrl), { cause: e instanceof Error ? e.message : String(e) });
    } finally {
      clearTimeout(timer);
    }
    await this.gate(res);
    return res;
  }

  /**
   * Partner-level refusals are configuration or load problems, not the user's
   * session — surface them as their own codes instead of retrying sign-in.
   */
  private async gate(res: Response): Promise<void> {
    if (res.status === 429) {
      const ms = retryAfterMs(res.headers.get('retry-after'));
      const sec = ms != null && ms > 0 ? Math.ceil(ms / 1000) : null;
      throw new LeviosaError('RATE_LIMITED', this.t.rateLimited(sec), { retryAfterSec: sec });
    }
    if (res.status !== 401 && res.status !== 403) return;
    const code = await res
      .clone()
      .json()
      .then((b: { code?: unknown }) => b?.code)
      .catch(() => undefined);
    if (code === 'INVALID_API_KEY') throw new LeviosaError('INVALID_API_KEY', this.t.invalidKey);
    if (code === 'ORIGIN_NOT_ALLOWED') throw new LeviosaError('ORIGIN_NOT_ALLOWED', this.t.originNotAllowed);
    // Acting for an address other than the signed-in one is never retryable.
    if (code === 'ADDRESS_MISMATCH') throw new LeviosaError('AUTH_FAILED', this.t.signInFailed, { code });
  }

  /**
   * JSON request. Signs in lazily; on a 401 re-signs once and retries.
   *
   * Reads, and submissions carrying an idempotency key, are retried on network
   * errors, timeouts, 429 and 5xx. A keyed submission that still gets no
   * answer becomes `SUBMIT_UNKNOWN` — it may have executed, so the caller must
   * not treat it as a plain failure.
   */
  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    opts: { auth?: boolean; signal?: AbortSignal; idempotencyKey?: string } = {},
  ): Promise<T> {
    const retryable = method === 'GET' || !!opts.idempotencyKey;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOnce<T>(method, path, body, opts);
      } catch (e) {
        if (!(e instanceof LeviosaError)) throw e;
        const transient = ['NETWORK', 'REQUEST_TIMEOUT', 'RATE_LIMITED', 'SERVER_ERROR'].includes(e.code);
        if (retryable && transient && attempt < this.retries) {
          const hinted = typeof e.details?.retryAfterSec === 'number' ? (e.details.retryAfterSec as number) * 1000 : null;
          const backoff = hinted ?? 400 * 2 ** attempt + Math.floor(Math.random() * 200);
          await sleep(Math.min(backoff, 10_000), opts.signal);
          continue;
        }
        if (opts.idempotencyKey && transient && e.code !== 'RATE_LIMITED') {
          throw new LeviosaError('SUBMIT_UNKNOWN', this.t.submitUnknown, { path, idempotencyKey: opts.idempotencyKey, cause: e.code });
        }
        throw e;
      }
    }
  }

  private async requestOnce<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    opts: { auth?: boolean; signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<T> {
    const useAuth = opts.auth !== false;
    let token = useAuth ? await this.token(false, opts.signal) : null;
    let res = await this.raw(method, path, body, token, opts.signal, opts.idempotencyKey);
    if (res.status === 401 && useAuth && this.signer) {
      this.tokens.set(null);
      token = await this.token(true, opts.signal);
      // Same idempotency key: if the first attempt did run, this one is answered from the record.
      res = await this.raw(method, path, body, token, opts.signal, opts.idempotencyKey);
    }
    // A refusal is never a reply: without this, an error body would render as the assistant's answer.
    if (res.status === 401) throw new LeviosaError(this.signer ? 'AUTH_FAILED' : 'NO_SIGNER', this.signer ? this.t.signInFailed : this.t.noSigner);
    if (res.status >= 500) {
      const detail = await res.json().then((b: { error?: unknown }) => (typeof b?.error === 'string' ? b.error : undefined)).catch(() => undefined);
      throw new LeviosaError('SERVER_ERROR', detail ?? this.t.serverError(res.status), { status: res.status, path });
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new LeviosaError('SERVER_ERROR', this.t.serverError(res.status), { status: res.status, path });
    }
  }

  /** A submission, keyed per action so a lost response can never execute twice. */
  private submit<T>(action: Action, path: SubmitPath, body: unknown, signal?: AbortSignal): Promise<T> {
    let key = this.submitKeys.get(`${action.id}:${path}`);
    if (!key) {
      key = newKey();
      this.submitKeys.set(`${action.id}:${path}`, key);
    }
    return this.request<T>('POST', path, body, { signal, idempotencyKey: key });
  }

  /** After an action settles, its keys are spent. */
  private forgetKeys(action: Action): void {
    for (const k of [...this.submitKeys.keys()]) if (k.startsWith(`${action.id}:`)) this.submitKeys.delete(k);
  }

  /** True when the API answers its health check. */
  async ping(): Promise<boolean> {
    try {
      const res = await this.raw('GET', '/health', undefined, null);
      return res.ok;
    } catch {
      return false;
    }
  }

  /* ---- read ----------------------------------------------------------- */

  /** Stablecoin, major-asset and lending balances across every supported chain. */
  async balances(address?: Address, opts: { signal?: AbortSignal } = {}): Promise<Balances> {
    const addr = address ?? this.address;
    if (!addr) throw new LeviosaError('NO_SIGNER', this.t.noAddress);
    const r = await this.request<Balances & { success: boolean; error?: string }>('GET', `/balances?address=${addr}`, undefined, { signal: opts.signal });
    if (!r.success) throw new LeviosaError('NETWORK', r.error ?? this.t.lookupFailed);
    const { success: _s, error: _e, ...data } = r;
    void _s;
    void _e;
    this.cachedBalances = { address: addr.toLowerCase(), at: Date.now(), data };
    return data;
  }

  /** Open Hyperliquid positions. */
  async positions(address?: Address, opts: { signal?: AbortSignal } = {}): Promise<PerpPosition[]> {
    const addr = address ?? this.address;
    if (!addr) throw new LeviosaError('NO_SIGNER', this.t.noAddress);
    const r = await this.request<{ success: boolean; positions?: PerpPosition[]; error?: string }>('GET', `/hypercore/positions/${addr}`, undefined, { signal: opts.signal });
    if (!r.success) throw new LeviosaError('NETWORK', r.error ?? this.t.lookupFailed);
    return r.positions ?? [];
  }

  private context() {
    const address = this.address ?? ZERO_ADDRESS;
    const cached = this.cachedBalances && this.cachedBalances.address === address.toLowerCase() && Date.now() - this.cachedBalances.at < 60_000 ? this.cachedBalances.data : null;
    return {
      userAddress: address,
      chainId: String(this.chainId),
      ...(cached
        ? {
            stableBalances: cached.chains,
            lendingPositions: Object.fromEntries(Object.entries(cached.lending).map(([cid, lb]) => [cid, lb.positions])),
          }
        : {}),
    };
  }

  /* ---- chat ----------------------------------------------------------- */

  /**
   * One question, one normalised reply. Informational answers stream through
   * `onText`; replies that can be executed come back with `turn.action`.
   */
  async ask(message: string, opts: AskOptions = {}): Promise<Turn> {
    const text = message.trim();
    if (!text) return { text: '' };
    const body = { message: text, context: this.context(), history: opts.history ?? [] };
    const token = await this.token(false, opts.signal);

    let streamed = '';
    let done: Turn | null = null;
    let failure: string | null = null;
    try {
      const res = await this.raw('POST', '/generate/stream', body, token, opts.signal);
      if (!res.ok || !res.body) throw new LeviosaError('NETWORK', `stream HTTP ${res.status}`);
      for await (const ev of readEvents(res.body)) {
        if (ev.type === 'chunk') {
          streamed += ev.text;
          opts.onText?.(ev.text, streamed);
        } else if (ev.type === 'action') {
          done = toTurn(ev.result, text);
        } else if (ev.type === 'done') {
          done ??= {
            text: streamed,
            actionCards: ev.actionCards?.filter((c) => c.type !== 'prediction').length ? ev.actionCards.filter((c) => c.type !== 'prediction') : undefined,
            suggestions: ev.suggestedActions?.length ? ev.suggestedActions : undefined,
          };
        } else if (ev.type === 'error') {
          failure = ev.error;
        }
      }
    } catch (e) {
      // Partner-level refusals would fail the fallback the same way — report them now.
      if (e instanceof LeviosaError && ['ABORTED', 'INVALID_API_KEY', 'ORIGIN_NOT_ALLOWED', 'RATE_LIMITED'].includes(e.code)) throw e;
      failure = e instanceof Error ? e.message : String(e);
    }
    if (done) return done;
    if (streamed) return { text: streamed };

    // The stream failed before producing anything — the plain endpoint gives the same answer.
    void failure;
    const r = await this.request<GenerateResult>('POST', '/generate', body, { signal: opts.signal });
    return toTurn(r, text);
  }

  /** A stateful chat that keeps history and per-action execution state. */
  conversation(options?: ConversationOptions): Conversation {
    return new Conversation(this, options);
  }

  /* ---- execute -------------------------------------------------------- */

  /**
   * Run an action — or a sentence, which is asked first. Order of gates:
   * policy → `confirm` → signatures. Rejects with `NOT_EXECUTABLE` (and the
   * reply in `details.turn`) when the sentence produced an answer rather than
   * an action.
   */
  async execute(target: string | Action | Turn, opts: ExecuteOptions = {}): Promise<ExecutionResult> {
    let action: Action | undefined;
    if (typeof target === 'string') {
      const turn = await this.ask(target, { history: opts.history, signal: opts.signal });
      if (!turn.action) throw new LeviosaError('NOT_EXECUTABLE', turn.text || this.t.nothingToExecute, { turn });
      action = turn.action;
    } else if ('kind' in target) {
      action = target;
    } else {
      if (!target.action) throw new LeviosaError('NOT_EXECUTABLE', target.text || this.t.nothingToExecute, { turn: target });
      action = target.action;
    }

    const verdict = await this.checkAsync(action);
    if (!verdict.ok) throw new LeviosaError('POLICY_BLOCKED', verdict.message, { reason: verdict.reason, action });
    if (!this.signer) throw new LeviosaError('NO_SIGNER', this.t.noSigner);
    if (opts.confirm && !(await opts.confirm(action))) throw new LeviosaError('NOT_CONFIRMED', this.t.notConfirmed, { action });
    if (opts.signal?.aborted) throw new LeviosaError('ABORTED', 'aborted');

    const result = await this.run(action, opts);
    this.forgetKeys(action);
    this.cachedBalances = null;
    this.emit({ type: 'executed', action, result });
    return result;
  }

  private run(action: Action, opts: ExecuteOptions): Promise<ExecutionResult> {
    switch (action.kind) {
      case 'supertx':
        return this.runSupertx(action, opts);
      case 'perp-order':
        return this.runPerpOrder(action, opts);
      case 'perp-withdraw':
        return this.runPerpWithdraw(action, opts);
      case 'xyz-order':
        return this.runXyzOrder(action, opts);
      case 'xyz-cancel':
        return this.runXyzCancel(action, opts);
      case 'xyz-send-asset':
        return this.runXyzSendAsset(action, opts);
      case 'bridge2-deposit':
        return this.runBridge2Deposit(action, opts);
      case 'fusion-deposit':
        return this.runFusionDeposit(action, opts);
      case 'hypercore-deposit':
        return this.runHyperCoreDeposit(action, opts);
      case 'merkl-claim':
        return this.runMerklClaim(action, opts);
    }
  }

  /**
   * Check an action against the configured policy without executing it. Non-
   * stable amounts are valued at the prices from the last `balances()` call;
   * without them such amounts come back `AMOUNT_UNKNOWN` (`execute` fetches
   * prices first, so it never refuses for that reason alone).
   */
  check(action: Action) {
    return checkPolicy(action, this.policy, { prices: this.prices(), locale: this.locale });
  }

  private prices(): UsdPrices {
    const p = this.cachedBalances?.data.prices;
    if (!p) return {};
    return Object.fromEntries(Object.entries(p).map(([k, v]) => [k.toLowerCase(), Number(v)]).filter(([, v]) => Number.isFinite(v as number) && (v as number) > 0));
  }

  private async checkAsync(action: Action) {
    const fresh = this.cachedBalances && Date.now() - this.cachedBalances.at < 60_000;
    if (needsPrices(action, this.policy) && !fresh && this.address) await this.balances().catch(() => undefined);
    return this.check(action);
  }

  private async sign<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof LeviosaError) throw e;
      if (isUserRejection(e)) throw new LeviosaError('USER_REJECTED', this.t.userRejected);
      throw new LeviosaError('SIGNER_ERROR', this.t.signerError(e instanceof Error ? e.message : String(e)), { cause: e });
    }
  }

  /** Sign every 7702 authorization a quote asks for — only ever for a trusted delegate. */
  private async authorize(requests: AuthorizationRequest[], status: (s: ExecutionStatus) => void): Promise<SignedAuthorization[]> {
    const signer = this.signer!;
    if (!signer.signAuthorization) throw new LeviosaError('SIGNER_UNSUPPORTED', this.t.needs7702);
    for (const req of requests) assertTrustedDelegate(req.address, this.trustedDelegates, this.t);
    const signed: SignedAuthorization[] = [];
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      status({ stage: 'authorizing', authorization: { index: i + 1, total: requests.length, chainId: req.chainId } });
      signed.push(await this.sign(() => signer.signAuthorization!({ address: req.address as Address, chainId: req.chainId, nonce: req.nonce })));
    }
    return signed;
  }

  /**
   * The Biconomy MEE path shared by every SuperTx-shaped action: quote →
   * (7702 authorizations → re-quote) → sign → execute → poll.
   *
   * Always a fresh quote: the SuperTx hash changes per quote, so one fetched
   * earlier would not match what the wallet signs now.
   */
  private async runMee(
    action: Action,
    chainIds: number[],
    quote: (authorizations?: SignedAuthorization[]) => Promise<SupertxQuoteResponse>,
    opts: ExecuteOptions,
  ): Promise<ExecutionResult> {
    const signer = this.signer!;
    const status = (s: ExecutionStatus) => opts.onStatus?.(s);
    await this.token(true, opts.signal);

    status({ stage: 'quoting' });
    let q = await quote();
    if (q.needsAuthorization && q.authorizations?.length) {
      const signed = await this.authorize(q.authorizations as AuthorizationRequest[], status);
      status({ stage: 'quoting' });
      q = await quote(signed);
    }
    if (!q.success || !q.quote) throw new LeviosaError('QUOTE_FAILED', q.error ?? this.t.noQuote, { action });

    const summary: QuoteSummary = { feeUsd: q.feeUsd, expectedOutput: q.expectedOutput, minReceived: q.minReceived, priceImpact: q.priceImpact, slippagePct: q.slippagePct };
    status({ stage: 'signing', quote: summary });

    const payload = (q.quote.payloadToSign as Record<string, unknown>[] | undefined)?.[0];
    if (!payload) throw new LeviosaError('QUOTE_FAILED', this.t.nothingToSign);
    const signable = (payload.signablePayload ?? payload) as Record<string, unknown> & { domain?: unknown; hashToSign?: string; message?: { raw?: string } };
    const hashToSign = (payload.hashToSign as string | undefined) ?? signable.hashToSign ?? signable.message?.raw;
    const signature = await this.sign(() =>
      signable.domain ? signer.signTypedData(signable as unknown as TypedDataPayload) : signer.signMessage(hashToSign ?? JSON.stringify(signable)),
    );

    status({ stage: 'submitting', quote: summary });
    const exec = await this.submit<{ success: boolean; supertxHash?: string; error?: string }>(
      action,
      '/supertx/execute',
      { signedQuote: { ...q.quote, payloadToSign: [{ ...payload, signature: normalizeV(signature) }] } },
      opts.signal,
    );
    if (!exec.success || !exec.supertxHash) throw new LeviosaError('EXECUTION_FAILED', exec.error ?? this.t.submitFailed, { action });
    return this.settle(action.kind, exec.supertxHash, chainIds, summary, opts);
  }

  /** Report `pending`, then poll to `confirmed` unless `wait: false`. */
  private async settle(kind: Action['kind'], hash: string, chainIds: number[], summary: QuoteSummary, opts: ExecuteOptions): Promise<ExecutionResult> {
    const status = (s: ExecutionStatus) => opts.onStatus?.(s);
    const base: ExecutionResult = { kind, status: 'submitted', quote: summary, supertxHash: hash, explorerUrl: MEE_EXPLORER + hash };
    status({ stage: 'pending', quote: summary, supertxHash: hash });
    if (opts.wait === false) return base;
    const st = await this.waitForSupertx(hash, chainIds, { timeoutMs: opts.timeoutMs, signal: opts.signal, onUpdate: (links) => status({ stage: 'pending', quote: summary, supertxHash: hash, explorerLinks: links }) });
    status({ stage: 'confirmed', quote: summary, supertxHash: hash, explorerLinks: st.explorerLinks });
    return { ...base, status: 'confirmed', explorerLinks: st.explorerLinks };
  }

  private async runSupertx(action: SupertxAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const result = await this.runMee(
      action,
      action.chainIds,
      (authorizations) =>
        this.request<SupertxQuoteResponse>(
          'POST',
          '/supertx/quote',
          {
            message: action.request,
            context: this.context(),
            ownerAddress: this.signer!.address,
            history: opts.history ?? [],
            ...(authorizations ? { authorizations } : {}),
          },
          { signal: opts.signal },
        ),
      opts,
    );
    if (result.status === 'confirmed') await this.recordCostBasis(action, result);
    return result;
  }

  /**
   * Buys and sells feed the backend's cost-basis ledger, which the portfolio
   * P&L reads. Best effort: the trade already happened, so a failed record is
   * a warning, never an error.
   */
  private async recordCostBasis(action: SupertxAction, result: ExecutionResult): Promise<void> {
    const owner = this.signer!.address;
    const tasks: Promise<unknown>[] = [];
    for (const p of action.proposals) {
      if (p.purchase) tasks.push(this.request('POST', '/purchase/record', { ownerAddress: owner, ...p.purchase, txHash: result.supertxHash }));
      if (p.sale) tasks.push(this.request('POST', '/purchase/sale', { ownerAddress: owner, token: p.sale.token, soldAmount: p.sale.soldAmount }));
    }
    const outcomes = await Promise.allSettled(tasks);
    if (outcomes.some((o) => o.status === 'rejected' || (o.value as { success?: boolean })?.success === false)) {
      (result.warnings ??= []).push('cost-basis: not recorded');
    }
  }

  /** Arbitrum USDC → HyperCore: a USDC transfer to Bridge2, run as a SuperTx with gas in USDC. */
  private async runBridge2Deposit(action: Bridge2DepositAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const d = action.deposit;
    assertAllowed(d.usdcAddress, [CANONICAL_USDC[42161]], 'USDC', this.t);
    assertAllowed(d.bridge2Address, [HYPERCORE_BRIDGE2], 'Bridge2', this.t);
    const calldata = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [d.bridge2Address as Address, BigInt(d.amountWei)] });
    const steps = [{ chain: '42161', to: d.usdcAddress, calldata, value: '0' }];
    return this.runMee(
      action,
      [42161],
      (authorizations) =>
        this.request<SupertxQuoteResponse>(
          'POST',
          '/supertx/bridge2-quote',
          { ownerAddress: this.signer!.address, steps, ...(authorizations ? { authorizations } : {}) },
          { signal: opts.signal },
        ),
      opts,
    );
  }

  /** Bridge + Morpho deposit in one signature (Biconomy Fusion). */
  private async runFusionDeposit(action: FusionDepositAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const d = action.deposit;
    const status = (s: ExecutionStatus) => opts.onStatus?.(s);
    type FusionQuote = { success: boolean; ready?: FusionDepositData['ready'] & { display?: { expectedOutput?: string; feeUsd?: string } }; needsAuthorization?: boolean; authorizations?: AuthorizationRequest[]; error?: string };
    const quote = (authorizations?: SignedAuthorization[]) =>
      this.request<FusionQuote>(
        'POST',
        '/fusion/bridge-deposit/quote',
        {
          ...d.quoteParams,
          ownerAddress: this.signer!.address,
          ...(authorizations ? { authorizations: authorizations.map(({ address, chainId, nonce, r, s, yParity }) => ({ address, chainId, nonce, r, s, yParity })) } : {}),
        },
        { signal: opts.signal },
      );
    await this.token(true, opts.signal);

    status({ stage: 'quoting' });
    let q = await quote();
    if (!q.ready && q.needsAuthorization && q.authorizations?.length) {
      const signed = await this.authorize(q.authorizations, status);
      status({ stage: 'quoting' });
      q = await quote(signed);
    }
    if (!q.success || !q.ready?.hashToSign) throw new LeviosaError('QUOTE_FAILED', q.error ?? this.t.noQuote, { action });

    const ready = q.ready;
    const summary: QuoteSummary = { feeUsd: ready.display?.feeUsd ?? ready.feeUsd, expectedOutput: ready.display?.expectedOutput ?? ready.expectedOutput };
    status({ stage: 'signing', quote: summary });
    const signature = await this.sign(() => this.signer!.signMessage(ready.hashToSign));

    status({ stage: 'submitting', quote: summary });
    const exec = await this.submit<{ success: boolean; supertxHash?: string; error?: string }>(
      action,
      '/fusion/bridge-deposit/execute',
      { ownerAddress: this.signer!.address, chainIds: ready.chainIds, signature: normalizeV(signature), __sdkQuote: ready.__sdkQuote },
      opts.signal,
    );
    if (!exec.success || !exec.supertxHash) throw new LeviosaError('EXECUTION_FAILED', exec.error ?? this.t.depositFailed, { action });
    return this.settle(action.kind, exec.supertxHash, ready.chainIds, summary, opts);
  }

  /** A plain transaction the wallet sends itself, then waits to be mined by the wallet's own RPC. */
  private async send(tx: TransactionRequest): Promise<Hex> {
    const signer = this.signer!;
    if (!signer.sendTransaction) throw new LeviosaError('SIGNER_UNSUPPORTED', this.t.needsSendTransaction);
    return this.sign(() => signer.sendTransaction!(tx));
  }

  /** HyperEVM → HyperCore. HyperEVM has no EIP-7702, so this is one plain transaction on chain 999. */
  private async runHyperCoreDeposit(action: HyperCoreDepositAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    assertHyperCoreSystemAddress(action.deposit.to, this.t);
    opts.onStatus?.({ stage: 'signing', signature: { index: 1, total: 1 } });
    const hash = await this.send({ chainId: 999, to: action.deposit.to as Address, data: action.deposit.calldata as Hex });
    opts.onStatus?.({ stage: 'confirmed' });
    return { kind: 'hypercore-deposit', status: 'submitted', txHashes: [{ chainId: 999, hash }] };
  }

  /** One claim per chain, each sent only to the Merkl distributor. */
  private async runMerklClaim(action: MerklClaimAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const txs = action.claim.chains.flatMap((c) => (c.tx ? [c.tx] : []));
    if (txs.length === 0) throw new LeviosaError('NOT_EXECUTABLE', this.t.nothingToClaim, { action });
    for (const tx of txs) assertAllowed(tx.to, MERKL_DISTRIBUTORS, 'Merkl', this.t);
    const txHashes: { chainId: number; hash: string }[] = [];
    for (let i = 0; i < txs.length; i++) {
      const tx = txs[i]!;
      opts.onStatus?.({ stage: 'signing', signature: { index: i + 1, total: txs.length } });
      txHashes.push({ chainId: tx.chainId, hash: await this.send({ chainId: tx.chainId, to: tx.to as Address, data: tx.calldata as Hex }) });
    }
    opts.onStatus?.({ stage: 'confirmed' });
    return { kind: 'merkl-claim', status: 'submitted', txHashes };
  }

  /** Unclaimed Merkl rewards on every chain — for a "claim" badge outside the chat. */
  async merklClaimable(address?: Address, opts: { signal?: AbortSignal } = {}): Promise<MerklClaimData> {
    const addr = address ?? this.address;
    if (!addr) throw new LeviosaError('NO_SIGNER', this.t.noAddress);
    const r = await this.request<MerklClaimData & { success?: boolean; error?: string }>('GET', `/merkl/claimable?address=${addr}`, undefined, { signal: opts.signal });
    if (r.success === false) throw new LeviosaError('NETWORK', r.error ?? this.t.lookupFailed);
    return r;
  }

  /** A claim action built from `merklClaimable()`, to pass to `execute`. */
  merklClaimAction(claim: MerklClaimData): MerklClaimAction {
    return { kind: 'merkl-claim', id: `mkl_${Date.now().toString(36)}`, title: 'Merkl rewards', claim };
  }

  /**
   * After a cross-chain move, wait until the funds are spendable on the
   * destination — the moment a follow-up (e.g. "now deposit it") can be quoted.
   * Resolves `true` when destination USDC rose by at least max(0.5, 80% of the
   * amount), `false` on timeout.
   */
  async waitForArrival(action: SupertxAction, opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {}): Promise<boolean> {
    const dest = action.chainIds.at(-1);
    const expected = Number(action.intent.amount ?? 0);
    if (!dest || action.chainIds.length < 2 || !this.address) return true;
    const usdcOn = (b: Balances) => Number(b.chains[String(dest)]?.usdc ?? 0) + Number(b.chains[String(dest)]?.usdce ?? 0);
    const start = usdcOn(this.cachedBalances?.data ?? (await this.balances()));
    const need = Math.max(0.5, Number.isFinite(expected) ? expected * 0.8 : 0);
    const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
    while (Date.now() < deadline) {
      await sleep(opts.intervalMs ?? 6000, opts.signal);
      const now = await this.balances().catch(() => null);
      if (now && usdcOn(now) - start >= need) return true;
    }
    return false;
  }

  /**
   * Poll a SuperTx until it settles. Resolves on success, rejects with
   * `EXECUTION_FAILED` on failure and `TIMEOUT` if it is still pending.
   */
  async waitForSupertx(
    supertxHash: string,
    chainIds: number[],
    opts: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal; onUpdate?: (explorerLinks?: string[]) => void } = {},
  ): Promise<SupertxStatusResponse> {
    const owner = this.signer?.address;
    if (!owner) throw new LeviosaError('NO_SIGNER', this.t.noSigner);
    const interval = opts.intervalMs ?? 4000;
    const deadline = Date.now() + (opts.timeoutMs ?? 240_000);
    while (Date.now() < deadline) {
      await sleep(interval, opts.signal);
      let st: SupertxStatusResponse;
      try {
        st = await this.request<SupertxStatusResponse>('POST', '/supertx/status', { ownerAddress: owner, chainIds, supertxHash, wait: false }, { signal: opts.signal });
      } catch (e) {
        if (e instanceof LeviosaError && e.code === 'ABORTED') throw e;
        continue; // transient — keep polling
      }
      opts.onUpdate?.(st.explorerLinks);
      const s = st.transactionStatus;
      if (s === 'SUCCESS' || s === 'MINED_SUCCESS') return st;
      if (s === 'FAILED' || s === 'MINED_FAIL') {
        const why = st.userOps?.find((u) => u.executionError)?.executionError;
        throw new LeviosaError('EXECUTION_FAILED', why ?? this.t.failedOnChain, { supertxHash, explorerLinks: st.explorerLinks });
      }
    }
    throw new LeviosaError('TIMEOUT', this.t.timeout, { supertxHash });
  }

  /** Hyperliquid recovers the signer from a raw signature over the EIP-712 digest. */
  private async signPerp(typed: TypedDataPayload) {
    const signer = this.signer!;
    if (signer.signHash) {
      const { EIP712Domain: _d, ...types } = typed.types;
      void _d;
      const digest = hashTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message } as Parameters<typeof hashTypedData>[0]);
      return splitSig(await this.sign(() => signer.signHash!(digest)));
    }
    return splitSig(await this.sign(() => signer.signTypedData(typed)));
  }

  private async runPerpOrder(action: PerpOrderAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const { order } = action;
    const status = (s: ExecutionStatus) => opts.onStatus?.(s);
    await this.token(true, opts.signal);
    const total = order.isClose ? 1 : 2;
    const warnings: string[] = [];

    if (!order.isClose) {
      status({ stage: 'signing', signature: { index: 1, total } });
      await this.setLeverage(action, order.assetIndex, order.leverage, warnings, opts.signal);
    }

    status({ stage: 'signing', signature: { index: total, total } });
    const signature = await this.signPerp(order.typedData);
    status({ stage: 'submitting' });
    const r = await this.submit<{ success: boolean; orderId?: string; error?: string }>(
      action,
      '/hypercore/order-submit',
      { action: order.action, nonce: order.nonce, signature },
      opts.signal,
    );
    if (!r.success) throw new LeviosaError('EXECUTION_FAILED', r.error ?? this.t.orderRejected, { action, warnings });
    status({ stage: 'confirmed' });
    return { kind: 'perp-order', status: 'confirmed', orderId: r.orderId, ...(warnings.length ? { warnings } : {}) };
  }

  /**
   * Leverage is a preference: if it can't be set, the order still goes at the
   * account's current setting and the reason lands in `warnings`. A wallet
   * rejection is not swallowed — the user meant to stop.
   */
  private async setLeverage(owner: Action, assetIndex: number, leverage: number, warnings: string[], signal?: AbortSignal): Promise<void> {
    try {
      const lev = await this.request<{ success: boolean; typedData?: TypedDataPayload; nonce?: number; action?: unknown; error?: string }>(
        'POST',
        '/hypercore/leverage-prepare',
        { assetIndex, leverage, isCross: false },
        { signal },
      );
      if (lev.success && lev.typedData && lev.nonce != null) {
        const signature = await this.signPerp(lev.typedData);
        const r = await this.submit<{ success: boolean; error?: string }>(owner, '/hypercore/leverage-submit', { action: lev.action, nonce: lev.nonce, signature }, signal);
        if (!r.success) warnings.push(`leverage: ${r.error ?? 'not updated'}`);
      } else warnings.push(`leverage: ${lev.error ?? 'not prepared'}`);
    } catch (e) {
      if (e instanceof LeviosaError && (e.code === 'USER_REJECTED' || e.code === 'ABORTED')) throw e;
      warnings.push(`leverage: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Stock/index perps: leverage via the API, then the order is built, signed and sent to Hyperliquid directly. */
  private async runXyzOrder(action: XyzOrderAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const { order } = action;
    const status = (s: ExecutionStatus) => opts.onStatus?.(s);
    const market = await this.hyperliquid.xyzMarket(order.shortName);
    const total = order.isClose ? 1 : 2;
    const warnings: string[] = [];

    if (!order.isClose) {
      await this.token(true, opts.signal);
      status({ stage: 'signing', signature: { index: 1, total } });
      await this.setLeverage(action, market.asset, order.leverage, warnings, opts.signal);
    }

    const hlAction = buildXyzOrderAction(market.asset, order);
    const nonce = Date.now();
    status({ stage: 'signing', signature: { index: total, total } });
    const signature = await this.signPerp(agentTypedData(actionHash(hlAction, nonce)));
    status({ stage: 'submitting' });
    const fill = Hyperliquid.parseOrder(await this.hyperliquid.exchange(hlAction, nonce, signature), this.t);
    status({ stage: 'confirmed' });
    return { kind: 'xyz-order', status: 'confirmed', fill, ...(fill.oid != null ? { orderId: String(fill.oid) } : {}), ...(warnings.length ? { warnings } : {}) };
  }

  /** Cancel every open order on one market (coin perp by asset index, xyz by name). */
  private async runXyzCancel(action: XyzCancelAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const { cancel } = action;
    const owner = this.signer!.address;
    const hl = this.hyperliquid;
    const asset = cancel.isCoin ? cancel.assetIndex : (await hl.xyzMarket(cancel.shortName)).asset;
    const oids = cancel.isCoin
      ? await hl.openOrderIds(owner, { coin: cancel.shortName })
      : await hl.openOrderIds(owner, { dex: 'xyz', coin: `xyz:${cancel.shortName}` });
    if (oids.length === 0) {
      opts.onStatus?.({ stage: 'confirmed' });
      return { kind: 'xyz-cancel', status: 'confirmed', cancelled: [] };
    }

    const hlAction = { type: 'cancel', cancels: oids.map((o) => ({ a: asset, o })) };
    const nonce = Date.now();
    opts.onStatus?.({ stage: 'signing', signature: { index: 1, total: 1 } });
    const signature = await this.signPerp(agentTypedData(actionHash(hlAction, nonce)));
    opts.onStatus?.({ stage: 'submitting' });
    const r = Hyperliquid.parseCancel(await hl.exchange(hlAction, nonce, signature), oids, this.t);
    if (r.cancelled.length === 0 && r.failed.length) throw new LeviosaError('EXECUTION_FAILED', r.failed.map((f) => f.error).join(', '), { action });
    opts.onStatus?.({ stage: 'confirmed' });
    return { kind: 'xyz-cancel', status: 'confirmed', cancelled: r.cancelled, ...(r.failed.length ? { warnings: r.failed.map((f) => `order ${f.oid}: ${f.error}`) } : {}) };
  }

  /** Move USDC from the main HyperCore account to the xyz dex, so the order it was needed for can go through. */
  private async runXyzSendAsset(action: XyzSendAssetAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const { transfer } = action;
    await this.token(true, opts.signal);
    const prep = await this.request<{ success: boolean; typedData?: TypedDataPayload; nonce?: number; action?: unknown; error?: string }>(
      'POST',
      '/hypercore/send-asset-prepare',
      { selfAddress: this.signer!.address, amount: Number(transfer.amount), destinationDex: 'xyz' },
      { signal: opts.signal },
    );
    if (!prep.success || !prep.typedData || prep.nonce == null) throw new LeviosaError('QUOTE_FAILED', prep.error ?? this.t.collateralFailed, { action });
    opts.onStatus?.({ stage: 'signing', signature: { index: 1, total: 1 } });
    const signature = await this.signPerp(prep.typedData);
    opts.onStatus?.({ stage: 'submitting' });
    const r = await this.submit<{ success: boolean; error?: string }>(action, '/hypercore/send-asset-submit', { action: prep.action, nonce: prep.nonce, signature }, opts.signal);
    if (!r.success) throw new LeviosaError('EXECUTION_FAILED', r.error ?? this.t.collateralFailed, { action });
    opts.onStatus?.({ stage: 'confirmed' });
    return { kind: 'xyz-send-asset', status: 'confirmed', followUpMessage: transfer.followUpMessage };
  }

  private async runPerpWithdraw(action: PerpWithdrawAction, opts: ExecuteOptions): Promise<ExecutionResult> {
    const { withdraw } = action;
    await this.token(true, opts.signal);
    opts.onStatus?.({ stage: 'signing', signature: { index: 1, total: 1 } });
    const signature = await this.signPerp(withdraw.typedData);
    opts.onStatus?.({ stage: 'submitting' });
    const r = await this.submit<{ success: boolean; error?: string }>(action, '/hypercore/withdraw-submit', { action: withdraw.action, nonce: withdraw.nonce, signature }, opts.signal);
    if (!r.success) throw new LeviosaError('EXECUTION_FAILED', r.error ?? this.t.withdrawRejected, { action });
    opts.onStatus?.({ stage: 'confirmed' });
    return { kind: 'perp-withdraw', status: 'confirmed' };
  }

  /* ---- events --------------------------------------------------------- */

  /** `executed` after every successful execution; `signer` when the wallet changes. */
  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: Parameters<Listener>[0]) {
    for (const l of this.listeners) l(e);
  }
}
