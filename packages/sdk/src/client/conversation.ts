import { LeviosaError } from './errors.js';
import { messages } from './messages.js';
import type { AskOptions, ExecuteOptions, Leviosa } from './leviosa.js';
import type { Action, ExecutionResult, ExecutionStage, HistoryTurn, Turn } from './types.js';

/**
 * `unknown`: the submission may have executed but no answer came back
 * (`SUBMIT_UNKNOWN`). Running the action again is safe — it reuses the same
 * idempotency key, so the backend answers with the first result instead of
 * executing twice — but show the user the state rather than a plain failure.
 */
export type ActionStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';

/** Where one action of the conversation stands. */
export interface ActionState {
  status: ActionStatus;
  /** Last execution stage reported while `running`. */
  stage?: ExecutionStage;
  result?: ExecutionResult;
  error?: LeviosaError;
}

export type ConversationMessage =
  | { id: string; role: 'user'; text: string }
  | {
      id: string;
      role: 'assistant';
      /** Markdown; grows while the reply streams. */
      text: string;
      streaming: boolean;
      /** Set once the reply is complete. `turn.action` is what `execute` takes. */
      turn?: Turn;
    };

export interface ConversationOptions {
  /** Earlier turns to continue from, oldest first. */
  history?: HistoryTurn[];
  /** Turns sent as context with each request. Default 20. */
  maxHistory?: number;
  /**
   * After an `xyz-send-asset` collateral move, ask the original request again
   * so the order it was for comes back as the next turn. Default true.
   */
  autoFollowUp?: boolean;
}

export type ConversationListener = (conversation: Conversation) => void;

const FOLLOW_UP_DELAY_MS = 1500;

/** Long replies are trimmed in history: the backend only needs the gist. */
const HISTORY_TEXT_LIMIT = 1000;

let seq = 0;
const uid = () => `m_${Date.now().toString(36)}${(seq = (seq + 1) % 1_000_000).toString(36)}`;

/**
 * A chat session: the transcript, the history sent with each request, and the
 * execution state of every action it produced. Bind `subscribe` to your UI
 * state and render `messages` + `stateOf(action.id)`.
 *
 * ```ts
 * const chat = lv.conversation();
 * chat.subscribe(() => render(chat.messages));
 * const turn = await chat.send('USDC 10개 아비트럼으로 보내줘');
 * if (turn.action) await chat.execute(turn.action, { confirm: showReviewCard });
 * ```
 */
export class Conversation {
  private readonly seed: HistoryTurn[];
  private readonly maxHistory: number;
  private readonly autoFollowUp: boolean;
  private list: ConversationMessage[] = [];
  private readonly states = new Map<string, ActionState>();
  private readonly listeners = new Set<ConversationListener>();
  private inflight: AbortController | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;
  private rev = 0;

  constructor(
    private readonly client: Leviosa,
    options: ConversationOptions = {},
  ) {
    this.seed = options.history ?? [];
    this.maxHistory = options.maxHistory ?? 20;
    this.autoFollowUp = options.autoFollowUp ?? true;
  }

  get messages(): readonly ConversationMessage[] {
    return this.list;
  }

  /** Increments on every change — a cheap snapshot key for UI bindings. */
  get revision(): number {
    return this.rev;
  }

  /** True while a reply is being generated. */
  get busy(): boolean {
    return this.inflight !== null;
  }

  /** What the next request will send as context. */
  get history(): HistoryTurn[] {
    const out: HistoryTurn[] = [...this.seed];
    for (const m of this.list) {
      if (m.role === 'user') out.push({ role: 'user', text: m.text });
      else if (!m.streaming && m.text) out.push({ role: 'model', text: m.text.slice(0, HISTORY_TEXT_LIMIT) });
    }
    return out.slice(-this.maxHistory);
  }

  stateOf(actionId: string): ActionState | undefined {
    return this.states.get(actionId);
  }

  /** Called after every change — new message, streamed text, execution stage. */
  subscribe(listener: ConversationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Send a message. Resolves with the complete reply; the transcript updates as
   * it streams. A new `send` while one is in flight aborts the earlier one.
   */
  async send(text: string, opts: Omit<AskOptions, 'history'> = {}): Promise<Turn> {
    const message = text.trim();
    if (!message) return { text: '' };

    this.inflight?.abort();
    const ctrl = new AbortController();
    this.inflight = ctrl;
    opts.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });

    const history = this.history;
    const reply: ConversationMessage = { id: uid(), role: 'assistant', text: '', streaming: true };
    this.list = [...this.list, { id: uid(), role: 'user', text: message }, reply];
    this.emit();

    try {
      const turn = await this.client.ask(message, {
        history,
        signal: ctrl.signal,
        onText: (delta, full) => {
          this.patch(reply.id, { text: full });
          opts.onText?.(delta, full);
        },
      });
      this.patch(reply.id, { text: turn.text, streaming: false, turn });
      if (turn.action) this.setState(turn.action.id, { status: 'pending' });
      return turn;
    } catch (e) {
      // An aborted reply is dropped; anything else stays visible as an empty turn.
      if (e instanceof LeviosaError && e.code === 'ABORTED') this.list = this.list.filter((m) => m.id !== reply.id);
      else this.patch(reply.id, { streaming: false });
      this.emit();
      throw e;
    } finally {
      if (this.inflight === ctrl) this.inflight = null;
    }
  }

  /** Stop the reply being generated, if any. */
  abort(): void {
    this.inflight?.abort();
  }

  /**
   * Execute an action from this conversation. The conversation's history is
   * used for the quote, and progress is tracked in `stateOf(action.id)`.
   */
  async execute(target: Action | Turn, opts: Omit<ExecuteOptions, 'history'> = {}): Promise<ExecutionResult> {
    if (!('kind' in target) && !target.action) throw new LeviosaError('NOT_EXECUTABLE', target.text || messages(this.client.locale).nothingToExecute, { turn: target });
    const action = 'kind' in target ? target : target.action!;
    const current = this.states.get(action.id);
    if (current?.status === 'running') throw new LeviosaError('NOT_EXECUTABLE', messages(this.client.locale).alreadyRunning, { action });
    if (current?.status === 'done') throw new LeviosaError('NOT_EXECUTABLE', messages(this.client.locale).alreadyDone, { action });

    this.setState(action.id, { status: 'running' });
    try {
      const result = await this.client.execute(action, {
        ...opts,
        history: this.history,
        onStatus: (s) => {
          this.setState(action.id, { status: 'running', stage: s.stage });
          opts.onStatus?.(s);
        },
      });
      this.setState(action.id, { status: 'done', stage: 'confirmed', result });
      if (this.autoFollowUp && result.followUpMessage) {
        // Hyperliquid takes a moment to credit the collateral before the order is re-planned.
        const followUp = result.followUpMessage;
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          if (!this.disposed) void this.send(followUp).catch(() => undefined);
        }, FOLLOW_UP_DELAY_MS);
        this.timers.add(timer);
      }
      return result;
    } catch (e) {
      const err = e instanceof LeviosaError ? e : new LeviosaError('EXECUTION_FAILED', e instanceof Error ? e.message : String(e));
      const cancelled = err.code === 'NOT_CONFIRMED' || err.code === 'USER_REJECTED' || err.code === 'ABORTED';
      const status: ActionStatus = cancelled ? 'cancelled' : err.code === 'SUBMIT_UNKNOWN' ? 'unknown' : 'failed';
      this.setState(action.id, { status, error: err });
      throw err;
    }
  }

  /** Clear the transcript and action states. The seed history is kept. */
  reset(): void {
    this.inflight?.abort();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.list = [];
    this.states.clear();
    this.emit();
  }

  /**
   * Stop everything: the reply in flight, scheduled follow-ups and listeners.
   * Call when the UI that owns this conversation goes away (the React hook
   * does it on unmount).
   */
  dispose(): void {
    this.disposed = true;
    this.inflight?.abort();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.listeners.clear();
  }

  private patch(id: string, fields: Partial<Extract<ConversationMessage, { role: 'assistant' }>>) {
    this.list = this.list.map((m) => (m.id === id && m.role === 'assistant' ? { ...m, ...fields } : m));
    this.emit();
  }

  private setState(id: string, state: ActionState) {
    this.states.set(id, state);
    this.emit();
  }

  private emit() {
    if (this.disposed) return;
    this.rev++;
    for (const l of this.listeners) l(this);
  }
}
