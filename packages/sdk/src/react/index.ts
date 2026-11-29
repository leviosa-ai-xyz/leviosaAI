/**
 * `@leviosasdk/sdk/react` — hooks over the Leviosa client.
 *
 * ```tsx
 * const lv = useLeviosaClient({ apiUrl, signer });
 * return <LeviosaProvider client={lv}><Chat /></LeviosaProvider>;
 *
 * function Chat() {
 *   const chat = useConversation();
 *   // chat.messages, chat.send(text), chat.execute(action, { confirm }), chat.stateOf(id)
 * }
 * ```
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Leviosa, type LeviosaConfig } from '../client/leviosa.js';
import { LeviosaError } from '../client/errors.js';
import type { Conversation, ConversationOptions } from '../client/conversation.js';
import type { LeviosaSigner } from '../client/signer.js';
import type { Address, Balances, MerklClaimData, PerpPosition } from '../client/types.js';

const Ctx = createContext<Leviosa | null>(null);

export function LeviosaProvider({ client, children }: { client: Leviosa; children?: ReactNode }) {
  return createElement(Ctx.Provider, { value: client }, children);
}

/** The client from the nearest `LeviosaProvider`. */
export function useLeviosa(): Leviosa {
  const lv = useContext(Ctx);
  if (!lv) throw new LeviosaError('CONFIG', 'useLeviosa must be used inside <LeviosaProvider client={…}>.');
  return lv;
}

/**
 * A client that follows its config. `signer` and `locale` update the existing
 * client in place (login, logout, account switch, language toggle). A change
 * to anything that defines *which* backend or partner it talks to or what it
 * allows — `apiUrl`, `apiKey`, `chainId`, `policy`, `trustedDelegates`,
 * timeouts — creates a new client (compared by value, so inline objects are
 * fine), and a stale key or URL can never keep being used silently.
 * `tokenStore` and `fetch` are taken from the config the client is created
 * with; changing only those does not recreate it.
 */
export function useLeviosaClient(config: LeviosaConfig = {}): Leviosa {
  const identity = JSON.stringify([
    config.apiUrl,
    config.apiKey,
    config.chainId,
    config.timeoutMs,
    config.retries,
    config.domain,
    config.hyperliquidUrl,
    config.policy,
    config.trustedDelegates,
  ]);
  const configRef = useRef(config);
  configRef.current = config;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- identity covers the value-compared fields
  const lv = useMemo(() => new Leviosa(configRef.current), [identity]);
  const signer = config.signer ?? null;
  useEffect(() => {
    lv.setSigner(signer);
  }, [lv, signer]);
  useEffect(() => {
    if (config.locale) lv.locale = config.locale;
  }, [lv, config.locale]);
  return lv;
}

/** Re-renders when the wallet changes. */
export function useLeviosaAddress(client?: Leviosa): Address | null {
  const lv = useClient(client);
  return useSyncExternalStore(
    useCallback((fn: () => void) => lv.on((e) => e.type === 'signer' && fn()), [lv]),
    () => lv.address,
    () => null,
  );
}

function useClient(client?: Leviosa): Leviosa {
  const fromCtx = useContext(Ctx);
  const lv = client ?? fromCtx;
  if (!lv) throw new LeviosaError('CONFIG', 'Pass a client or render inside <LeviosaProvider>.');
  return lv;
}

export interface UseConversation {
  conversation: Conversation;
  messages: Conversation['messages'];
  busy: boolean;
  send: Conversation['send'];
  execute: Conversation['execute'];
  stateOf: Conversation['stateOf'];
  abort: () => void;
  reset: () => void;
}

/**
 * A conversation bound to React state. It lives as long as the component and
 * is recreated when the wallet changes, so one user's transcript never carries
 * into another's session.
 */
export function useConversation(options?: ConversationOptions & { client?: Leviosa }): UseConversation {
  const lv = useClient(options?.client);
  const address = useLeviosaAddress(lv);
  const opts = useRef(options);
  opts.current = options;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new wallet means a new conversation
  const conversation = useMemo(() => lv.conversation(opts.current), [lv, address]);
  useEffect(() => () => conversation.dispose(), [conversation]);

  useSyncExternalStore(
    useCallback((fn: () => void) => conversation.subscribe(fn), [conversation]),
    () => conversation.revision,
    () => 0,
  );

  // Stable per conversation, so they are safe in dependency arrays.
  const fns = useMemo(
    () => ({
      send: conversation.send.bind(conversation),
      execute: conversation.execute.bind(conversation),
      stateOf: conversation.stateOf.bind(conversation),
      abort: () => conversation.abort(),
      reset: () => conversation.reset(),
    }),
    [conversation],
  );
  return { conversation, messages: conversation.messages, busy: conversation.busy, ...fns };
}

export interface AsyncData<T> {
  data: T | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

/** Loads for the current wallet (or `address`), and again after every execution. */
function useWalletRead<T>(
  read: (lv: Leviosa, address: Address, signal: AbortSignal) => Promise<T>,
  address: Address | undefined,
  client: Leviosa | undefined,
): AsyncData<T> {
  const lv = useClient(client);
  const current = useLeviosaAddress(lv);
  const target = address ?? current;
  const [state, setState] = useState<{ data: T | null; loading: boolean; error: Error | null }>({ data: null, loading: false, error: null });
  const seq = useRef(0);
  const inflight = useRef<AbortController | null>(null);
  const readRef = useRef(read);
  readRef.current = read;

  const refresh = useCallback(async () => {
    const id = ++seq.current;
    // A newer read supersedes the older one — cancel it rather than let it race.
    inflight.current?.abort();
    if (!target) return setState({ data: null, loading: false, error: null });
    const ctrl = new AbortController();
    inflight.current = ctrl;
    setState((s) => ({ ...s, loading: true }));
    try {
      const data = await readRef.current(lv, target, ctrl.signal);
      if (id === seq.current) setState({ data, loading: false, error: null });
    } catch (e) {
      if (e instanceof LeviosaError && e.code === 'ABORTED') return;
      if (id === seq.current) setState((s) => ({ ...s, loading: false, error: e instanceof Error ? e : new Error(String(e)) }));
    }
  }, [lv, target]);

  useEffect(() => {
    setState({ data: null, loading: false, error: null });
    void refresh();
    return () => inflight.current?.abort();
  }, [refresh]);
  useEffect(() => lv.on((e) => e.type === 'executed' && void refresh()), [lv, refresh]);

  return { ...state, refresh };
}

/** Multi-chain balances. Also primes the chat context so the assistant knows the holdings. */
export function useBalances(address?: Address, client?: Leviosa): AsyncData<Balances> {
  return useWalletRead((lv, a, signal) => lv.balances(a, { signal }), address, client);
}

/** Open Hyperliquid positions. */
export function usePositions(address?: Address, client?: Leviosa): AsyncData<PerpPosition[]> {
  return useWalletRead((lv, a, signal) => lv.positions(a, { signal }), address, client);
}

/** Unclaimed Merkl rewards; pass `lv.merklClaimAction(data)` to `execute` to claim. */
export function useMerklClaimable(address?: Address, client?: Leviosa): AsyncData<MerklClaimData> {
  return useWalletRead((lv, a, signal) => lv.merklClaimable(a, { signal }), address, client);
}

export type { LeviosaSigner };
