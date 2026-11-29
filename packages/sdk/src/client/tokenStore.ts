import type { TokenStore } from './leviosa.js';

type Session = { address: string; token: string };

/** In memory only: the user signs in again after a reload. The default. */
export function memoryTokenStore(): TokenStore {
  let v: Session | null = null;
  return { get: () => v, set: (x) => void (v = x) };
}

/**
 * Keeps the session in `localStorage` (or any Storage) so a reload does not ask
 * for the sign-in signature again. The token is bound to one address and
 * expires on its own; `Leviosa` ignores a stored token for any other address.
 * Storage that is unavailable (private mode, SSR, blocked) degrades to memory.
 */
export function browserTokenStore(key = 'leviosa.session', storage?: Storage): TokenStore {
  const mem = memoryTokenStore();
  const store = (): Storage | null => {
    try {
      return storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    } catch {
      return null;
    }
  };
  return {
    get() {
      try {
        const raw = store()?.getItem(key);
        if (!raw) return mem.get();
        const v = JSON.parse(raw) as Partial<Session>;
        return typeof v.address === 'string' && typeof v.token === 'string' ? { address: v.address, token: v.token } : null;
      } catch {
        return mem.get();
      }
    },
    set(v) {
      mem.set(v);
      try {
        const s = store();
        if (!s) return;
        if (v) s.setItem(key, JSON.stringify(v));
        else s.removeItem(key);
      } catch {
        // Storage full or blocked — memory still holds the session.
      }
    },
  };
}
