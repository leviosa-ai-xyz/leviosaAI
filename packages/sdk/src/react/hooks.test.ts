// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useLeviosaClient } from './index.js';
import { browserTokenStore, type Leviosa, type LeviosaConfig } from '../index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Renders the hook with each config in turn; returns the client per render. */
async function clientsFor(configs: LeviosaConfig[]): Promise<Leviosa[]> {
  const seen: Leviosa[] = [];
  const Probe = ({ config }: { config: LeviosaConfig }) => {
    seen.push(useLeviosaClient(config));
    return null;
  };
  const root = createRoot(document.createElement('div'));
  for (const config of configs) await act(async () => root.render(createElement(Probe, { config })));
  await act(async () => root.unmount());
  return seen;
}

describe('useLeviosaClient', () => {
  it('keeps one client across re-renders with inline objects and a fresh token store each time', async () => {
    const make = (): LeviosaConfig => ({ apiKey: 'pk_test_a', policy: { maxLeverage: 5 }, tokenStore: browserTokenStore('k') });
    const [a, b, c] = await clientsFor([make(), make(), make()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('creates a new client when the key or URL changes, and applies locale in place', async () => {
    const [a, b, c] = await clientsFor([{ apiKey: 'pk_test_a' }, { apiKey: 'pk_test_b' }, { apiKey: 'pk_test_b', locale: 'ko' }]);
    expect(a).not.toBe(b);
    expect(b).toBe(c);
    expect(c!.locale).toBe('ko');
  });
});
