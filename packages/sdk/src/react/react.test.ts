// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { Leviosa } from '../client/leviosa.js';
import { fromViemAccount } from '../client/signer.js';
import { LeviosaProvider, useConversation, useLeviosaAddress, useLeviosaClient, type UseConversation } from './index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sse = (...frames: unknown[]) => new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const fetchImpl = (async () => sse({ type: 'chunk', text: '안녕' }, { type: 'chunk', text: '하세요' }, { type: 'done' })) as unknown as typeof fetch;

function mount(el: ReturnType<typeof createElement>) {
  const div = document.createElement('div');
  const root = createRoot(div);
  act(() => root.render(el));
  return { div, unmount: () => act(() => root.unmount()) };
}

describe('@leviosasdk/sdk/react', () => {
  it('useConversation re-renders as the reply streams in', async () => {
    const lv = new Leviosa({ apiUrl: 'https://api.test', fetch: fetchImpl });
    let chat!: UseConversation;
    const renders: number[] = [];
    function Chat() {
      chat = useConversation();
      renders.push(chat.messages.length);
      return createElement('p', null, chat.messages.map((m) => m.text).join('|'));
    }
    const { div, unmount } = mount(createElement(LeviosaProvider, { client: lv }, createElement(Chat)));
    await act(async () => void (await chat.send('hi')));
    expect(div.textContent).toBe('hi|안녕하세요');
    expect(renders.length).toBeGreaterThan(2);
    unmount();
  });

  it('a new wallet starts a new conversation', async () => {
    const a = fromViemAccount(privateKeyToAccount(generatePrivateKey()));
    const b = fromViemAccount(privateKeyToAccount(generatePrivateKey()));
    let chat!: UseConversation;
    let address: string | null = null;
    function App({ signer }: { signer: typeof a }) {
      const lv = useLeviosaClient({ apiUrl: 'https://api.test', fetch: fetchImpl, signer });
      return createElement(LeviosaProvider, { client: lv }, createElement(Inner));
    }
    function Inner() {
      chat = useConversation();
      address = useLeviosaAddress();
      return null;
    }
    const div = document.createElement('div');
    const root = createRoot(div);
    act(() => root.render(createElement(App, { signer: a })));
    // The token exchange would need a backend; chat without a session is enough here.
    await act(async () => void (await chat.send('hi').catch(() => undefined)));
    const first = chat.conversation;
    act(() => root.render(createElement(App, { signer: b })));
    expect(address).toBe(b.address);
    expect(chat.conversation).not.toBe(first);
    expect(chat.messages).toHaveLength(0);
    act(() => root.unmount());
  });
});
