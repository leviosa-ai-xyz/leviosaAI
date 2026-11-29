# `@leviosasdk/sdk`

The SDK behind [Leviosa](https://leviosaai.com), the AI trading wallet for GIWA.
A user says *"새로 졸업한 토큰 0.001 ETH어치 사줘"* ("buy 0.001 ETH of the token that
just graduated"); your app shows the venue, price, fee and safety check; the user
signs once; and an EIP-7702 policy wallet enforces KRW limits and a venue
allowlist on-chain. The model only fills a typed intent. Addresses, calldata and
minimum output come from code and on-chain reads.

| Entry point | For |
|---|---|
| `@leviosasdk/sdk/launchpad` | One interface over 18 GIWA launchpads and DEXes: read a market, quote a trade by simulating it, and build the batch through `LeviosaLaunchRouter` with the platform fee (0.03%) in the same transaction. **GIWA Sepolia, unaudited.** |
| `@leviosasdk/sdk/giwa` | The GIWA pipeline: an intent parser that runs on your server with your own LLM key, a planner, and helpers for the on-chain policy delegate (KRW limits, allowlist, 2FA step-up, session keys). **GIWA Sepolia, unaudited.** |
| `@leviosasdk/sdk/options` | CallPut options on GIWA: market feed, spreads, and order building. |
| `@leviosasdk/sdk/wallet` | Self-custodial key handling: 2-of-3 Shamir key shares (device / auth / password-encrypted recovery). **Unaudited.** |
| `@leviosasdk/sdk` | The Leviosa API client: chat, actions, signing and execution through Leviosa's backend. Needs a partner key (see [Partner keys](#partner-keys)). |
| `@leviosasdk/sdk/react` | Hooks over the API client: `useLeviosaClient`, `useConversation`, `useBalances`, `usePositions`. |

The on-chain entry points (`/launchpad`, `/giwa`, `/options`, `/wallet`) need no
Leviosa key: they talk to GIWA directly through your own client and wallet.

## Install

```bash
npm i @leviosasdk/sdk viem
```

`viem` is a peer dependency; `react` (18+) is an optional one, needed only for `@leviosasdk/sdk/react`. Runtime dependencies: `zod` and `shamir-secret-sharing` (Privy's audited implementation, used by `./wallet`). The package is ESM and needs Node 20+ or a modern browser.
React Native works when the runtime provides a `fetch` with streaming bodies (or pass one via `fetch`), `TextDecoder` and `AbortController`.

## Quick start: buy a GIWA launch token

```ts
import { loadLaunchpadNetwork, planLaunchBuy, quoteBuy, readMarket, readTokenInfo, batchMatchesTrade } from '@leviosasdk/sdk/launchpad';

const network = loadLaunchpadNetwork(registryJson, routerAddress);   // packages/contracts/deployments
const market = await readMarket(client, network, 'gamapad', token);
const quote = await quoteBuy(client, network, market, { account, ethIn, feeBps: 3 });
const plan = planLaunchBuy({
  network, market, account, krwPerEth, nonce, deadline,
  token: await readTokenInfo(client, token),
  ethIn, feeBps: 3, expectedTokensOut: quote.amountOut,
});

// A launch token has no on-chain price, so the floor in the order is what protects
// the trade. Check the numbers you show against the bytes you sign.
if (!batchMatchesTrade(plan.steps, plan.launch)) throw new Error('Do not sign this.');
```

The registry and router address are in
[`packages/contracts/deployments`](https://github.com/leviosa-ai-xyz/leviosaAI/tree/main/packages/contracts/deployments).

## Leviosa API client

The root entry point talks to Leviosa's backend and needs a publishable partner key.

```ts
import { Leviosa, browserTokenStore, fromEip1193 } from '@leviosasdk/sdk';

const provider = await wallet.getEthereumProvider();   // any EIP-1193 provider
const lv = new Leviosa({
  // apiUrl defaults to LEVIOSA_API_URL (https://sdk-api.leviosaai.com) — an origin, no /api.
  apiKey: 'pk_live_…',                                  // your publishable partner key
  signer: fromEip1193(provider, wallet.address, {
    // EIP-7702 delegation, needed the first time an account executes on a chain.
    signAuthorization: (req) => signAuthorization({ contractAddress: req.address, chainId: req.chainId, nonce: req.nonce }),
    rawSignMethod: 'secp256k1_sign',
  }),
  policy: { maxAmountUsd: 1_000, maxLeverage: 5 },
  locale: 'ko',                                         // SDK-written messages in Korean
  tokenStore: browserTokenStore(),                      // stay signed in across reloads
});

const chat = lv.conversation();
chat.subscribe(() => render(chat.messages));

const turn = await chat.send('USDC 10개 보내줘');
if (turn.action) {
  const result = await chat.execute(turn.action, {
    confirm: (action) => showReviewCard(action),   // return false → nothing is signed
    onStatus: (s) => setStage(s.stage),
  });
  showReceipt(result.explorerUrl);
}
```

The first request that needs a session signs the user in with SIWE
automatically. Call `lv.connect()` if you want the sign-in prompt to appear at a
time you choose.

## React

```tsx
import { LeviosaProvider, useLeviosaClient, useConversation, useBalances } from '@leviosasdk/sdk/react';

function App({ signer }: { signer: LeviosaSigner | null }) {
  const lv = useLeviosaClient({ apiUrl, signer, policy: { maxLeverage: 5 } });  // signer changes are applied
  return <LeviosaProvider client={lv}><Chat /></LeviosaProvider>;
}

function Chat() {
  const chat = useConversation();            // new wallet → new conversation
  const { data: balances } = useBalances();  // refetched after every execution
  return (
    <>
      {chat.messages.map((m) => <Bubble key={m.id} message={m} />)}
      {/* for an assistant message with m.turn?.action: */}
      {/* <ReviewCard state={chat.stateOf(action.id)} onConfirm={() => chat.execute(action)} /> */}
    </>
  );
}
```

`useConversation` re-renders on every transcript change, streamed text included, and on every change in execution state. Its functions stay stable, so they can go in dependency arrays.


## Concepts

### Turn

`ask` and `send` return one normalised reply:

```ts
interface Turn {
  text: string;               // markdown; streams through onText / chat.messages
  action?: Action;            // present when the reply can be executed
  unsupported?: UnsupportedKind;  // recognised, but not executable through the SDK yet
  yieldTable?: YieldRow[];    // "예치할만한 곳 보여줘"
  actionCards?: ActionCard[];
  quickReplies?: QuickReply[];
  suggestions?: Suggestion[];
  limitReached?: boolean;     // the daily free-chat quota is used up
  raw?: GenerateResult;       // the untouched backend payload
}
```

### Action

| `kind` | What | Signatures |
|---|---|---|
| `supertx` | Transfer, bridge, Morpho deposit/withdraw, Aave/Compound withdraw. One or more chains. | EIP-7702 authorization per new chain (first time only), then one SuperTx signature. Gas is paid in USDC. |
| `perp-order` | Hyperliquid crypto perp open or close | Open: set leverage, then place the order (2). Close: 1. |
| `perp-withdraw` | Hyperliquid → EVM chain | 1 |
| `xyz-order` | Hyperliquid stock / index / commodity / FX perp (the HIP-3 `xyz` dex): open with optional TP/SL, conditional entry, or close | Open: set leverage, then the order (2). Close: 1. |
| `xyz-cancel` | Cancel open orders (e.g. a pending conditional entry) on one market | 1 when there is something to cancel, else 0 |
| `xyz-send-asset` | Move USDC collateral from the main HyperCore account to the xyz dex | 1. `result.followUpMessage` is the original request; `Conversation` asks it again automatically. |
| `bridge2-deposit` | Arbitrum USDC → HyperCore, through Hyperliquid's Bridge2 — how a new user funds perps | Like `supertx`: 7702 on first use, then 1. Gas in USDC. |
| `fusion-deposit` | Bridge to another chain and deposit into a Morpho vault | 7702 per missing chain, then 1 |
| `hypercore-deposit` | HyperEVM → HyperCore (HyperEVM has no EIP-7702) | 1 plain transaction; needs `signer.sendTransaction` |
| `merkl-claim` | Merkl rewards, every chain that has some. Also from `lv.merklClaimable()` → `lv.merklClaimAction(data)` | 1 plain transaction per chain; needs `signer.sendTransaction` |

Only deposits to a centralised exchange arrive as `turn.unsupported` (`'exchange-deposit'`): that flow belongs to the Leviosa consumer app.

**Spot trading (buying, selling or swapping tokens) is not offered to wallets.** In
the Leviosa consumer app, spot trading goes through a centralised exchange. For
traffic that carries a partner key, the backend answers a buy, sell or swap
request with a plain "not supported" reply and never an order flow.

`execute` always requests a fresh quote before signing, because the SuperTx hash
changes with every quote. An action from a few minutes ago is safe to execute.

### Gates, in order

1. **`policy`** (`ClientPolicy`): checked locally. When it fails, `execute` throws `POLICY_BLOCKED`, and nothing is sent.
2. **`confirm`**: your review card. Returning `false` throws `NOT_CONFIRMED`, and nothing is signed.
3. **Signatures**: the user's wallet. A rejection throws `USER_REJECTED`, and nothing is executed.

The backend runs its own guards regardless of these gates: it blocks prompt injection and seed-phrase requests, refuses price predictions and investment advice, caps slippage, and applies leverage rules.

### Signing guards

The backend decides what to sign, but the SDK decides whether the wallet
agrees. So a compromised or buggy backend cannot redirect a signature. These
checks run before any signature is requested, and a failure throws
`UNSAFE_REQUEST`:

| Guard | Allowlist |
|---|---|
| EIP-7702 delegate | Biconomy Nexus `0x00000000383e8cbe298514674ea60ee1d1de50ac` only (override: `trustedDelegates`) |
| Bridge2 deposit | Arbitrum native USDC, sent to Bridge2 `0x2df1c51e09aecf9cacb7bc98cb1742757f163df7` |
| HyperCore deposit | the `0x20…00‖index` system-address pattern |
| Merkl claim | distributor `0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae` |

These are the same allowlists the Leviosa consumer app uses.

### After execution

- **Cost basis.** When a proposal carries `purchase` or `sale` metadata, the SDK records it to the backend's cost-basis ledger (`/purchase/record`, `/purchase/sale`). The wallet surface does not produce spot trades today, so this only fires for consumer-app-style proposals. If recording fails, the SDK adds `'cost-basis: not recorded'` to `result.warnings` and still reports success.
- **Cross-chain moves with a follow-up**, such as "bridge, then deposit": call `lv.waitForArrival(action)` before offering `action.followUp`. It resolves once the destination USDC has risen by at least max(0.5, 80% of the amount), so the follow-up can be quoted against funds that are actually there.

### Stock and index perps

The Leviosa API returns only the order parameters for xyz markets, so the SDK
does the rest. It resolves the market's asset id from Hyperliquid at runtime,
because the id depends on the dex's position and is never hard-coded. It then
builds the action, hashes it with msgpack and keccak, gets the user's signature,
and submits to Hyperliquid directly. Hashing is tested byte-for-byte against
`@msgpack/msgpack`, the encoder the backend uses. Pass `hyperliquidUrl` to point
at the testnet.

### Execution status

`onStatus` reports each stage in order: `quoting` → `authorizing` (7702, with
`{ index, total, chainId }`) → `signing` → `submitting` → `pending` (repeats as
explorer links arrive) → `confirmed`. Pass `wait: false` to return as soon as
the transaction is submitted.

## API

### `new Leviosa(config)`

| option | |
|---|---|
| `apiUrl` | Origin of the Leviosa API. Default `LEVIOSA_API_URL` = `https://sdk-api.leviosaai.com`. The SDK adds `/api` itself; a URL ending in `/api` is refused (`CONFIG`). |
| `timeoutMs` | Per-request timeout to the response headers. Default `30000`. A hung request fails as `REQUEST_TIMEOUT`. |
| `retries` | Retries for reads and idempotent submissions on network errors, timeouts, 429 and 5xx, with exponential backoff honouring `Retry-After`. Default `2`. |
| `apiKey` | Your **publishable** partner key (`pk_live_…` / `pk_test_…`). It identifies your wallet for rate limits, your per-partner policy and allowed origins. It is not a secret and grants nothing by itself, because every user action still needs the user's own sign-in and signatures. The SDK refuses anything that is not a `pk_…` key (`CONFIG`), an `sk_…` key above all. |
| `signer` | A `LeviosaSigner`. Chat works without one; execution needs one. Swap it with `lv.setSigner()`. |
| `chainId` | The chain the user is on when a request doesn't name one. Default `8453` (Base). |
| `policy` | `ClientPolicy`. See below. |
| `tokenStore` | Where the session token is kept. Default: in memory. `browserTokenStore()` keeps users signed in across reloads. |
| `locale` | `'en'` (default) or `'ko'`, for the messages the SDK writes itself. You can change it later with `lv.locale = 'ko'`. |
| `trustedDelegates` | EIP-7702 delegates the wallet may authorize. Default: Nexus only. |
| `hyperliquidUrl` | Hyperliquid API for stock perps. Default: mainnet. |
| `fetch` | A custom fetch, for tests and React Native. |

| method | |
|---|---|
| `ask(message, { history?, onText?, signal? })` | Returns one `Turn`. If the stream fails, the SDK retries on the non-streaming endpoint. |
| `execute(target, { confirm?, onStatus?, wait?, timeoutMs?, signal? })` | `target` is an `Action`, a `Turn`, or a sentence (which is asked first). |
| `conversation({ history?, maxHistory? })` | Returns a stateful `Conversation`. |
| `check(action)` | Runs the policy check without executing. |
| `balances(address?, { signal? })` | Stablecoin, major-asset and lending balances on every chain. Balances fetched within the last minute are also sent as chat context. |
| `positions(address?, { signal? })` | Open Hyperliquid positions. |
| `merklClaimable(address?, { signal? })` · `merklClaimAction(data)` | Lists unclaimed rewards, and builds the action that claims them. |
| `waitForArrival(action, { timeoutMs? })` | Waits after a cross-chain move until the funds have landed on the destination chain. |
| `hyperliquid` | Direct Hyperliquid access: `xyzMarkets()`, `openOrderIds()`. |
| `waitForSupertx(hash, chainIds, opts)` | Polls a submitted SuperTx until it settles. |
| `connect()` / `disconnect()` / `connected` | Session control. |
| `on(listener)` | Fires `executed` after every successful execution and `signer` when the wallet changes. |
| `ping()` | Returns `true` when the API is reachable. |

### `Conversation`

| | |
|---|---|
| `send(text, { onText?, signal? })` | Sends the conversation history as context. Calling it while a reply is in flight aborts the earlier reply. |
| `execute(action \| turn, opts)` | Same options as `lv.execute`. Progress is recorded in `stateOf`. |
| `messages` | `{ id, role: 'user' \| 'assistant', text, streaming?, turn? }[]` |
| `stateOf(actionId)` | `{ status: 'pending' \| 'running' \| 'done' \| 'failed' \| 'cancelled', stage?, result?, error? }` |
| `subscribe(fn)` | Called after every change. Returns an unsubscribe function. |
| `abort()` · `reset()` | Stops the reply in flight · clears the transcript and action states. |

### Signers

```ts
fromEip1193(provider, address, { signAuthorization?, rawSignMethod? })  // browser wallets, Privy, WalletConnect
fromViemAccount(privateKeyToAccount(key), { sendTransaction? })         // servers, scripts, tests
```

Or implement `LeviosaSigner` yourself:
`{ address, signMessage, signTypedData, signAuthorization?, signHash?, sendTransaction? }`.
`fromEip1193` implements `sendTransaction` with `wallet_switchEthereumChain` +
`eth_sendTransaction`.

### `ClientPolicy`

```ts
import { INTENTS } from '@leviosasdk/sdk';
{
  maxAmountUsd?: number;     // USD value one action may move out — see below
  maxLeverage?: number;      // coin and stock perp opens
  allowIntents?: string[];   // e.g. [INTENTS.transfer, INTENTS.bridge]
  blockIntents?: string[];   // e.g. [INTENTS.perpOpen, INTENTS.stockPerpOpen]
}
```

The backend may label an action with any alias its strategies accept, such as
`"send"`, `"cross_chain_transfer"` or `"아베 출금"`. The SDK folds these into the
canonical `INTENTS` names before your policy sees them, so
`allowIntents: [INTENTS.transfer]` holds for all of them.

| `INTENTS.` | name |
|---|---|
| `transfer` · `bridge` · `swap` | `transfer` · `bridge` · `swap` |
| `morphoDeposit` · `morphoWithdraw` · `aaveWithdraw` · `compoundWithdraw` | `morpho deposit` · `morpho withdraw` · `aave withdraw` · `compound withdraw` |
| `perpOpen` · `perpClose` · `perpWithdraw` · `hypercoreDeposit` | `hypercore_order` · `hypercore_close` · `hypercore_withdraw` · `hypercore_deposit` |
| `stockPerpOpen` · `stockPerpClose` · `stockPerpCancel` · `stockPerpCollateral` | `xyz_order` · `xyz_close` · `xyz_cancel` · `xyz_send_asset` |
| `fusionDeposit` · `merklClaim` | `fusion_deposit` · `merkl_claim` |

Your partner account can also disable intents **on the server**
(`policy.disabledIntents`). A disabled intent is never delivered to your users
as something executable, whatever the client does.

How `maxAmountUsd` measures each action:

- **Transfers, bridges and deposits:** the amount. Non-stable assets are valued at the latest prices; `execute` fetches the prices when it needs them.
- **Opening a perp:** the margin committed, which is size × the signed limit price ÷ leverage.
- **Withdrawals, collateral moves, Bridge2 and Fusion deposits:** the USDC amount.
- **Closes, cancels and claims:** never capped.

Amounts the SDK can't prove are refused while a cap is set, for example "전액", "절반", or an asset with no price.

### Errors

Everything the root client and the React hooks throw is a `LeviosaError` with a stable `code`:

| code | meaning |
|---|---|
| `CONFIG` | Developer error: bad `apiUrl`, a non-`pk_` key, a hook outside its provider. |
| `INVALID_API_KEY` · `ORIGIN_NOT_ALLOWED` | Partner configuration on your side. |
| `NO_SIGNER` · `SIGNER_UNSUPPORTED` · `AUTH_FAILED` | Wallet/session state. |
| `USER_REJECTED` · `NOT_CONFIRMED` | The user stopped. Nothing executed. Not an error to report. |
| `SIGNER_ERROR` | The wallet failed for another reason (locked, disconnected, unsupported method). |
| `RATE_LIMITED` | `details.retryAfterSec`. Already retried for reads. |
| `NETWORK` · `REQUEST_TIMEOUT` · `SERVER_ERROR` | Transport; `SERVER_ERROR` has `details.status`. Already retried for reads. |
| `QUOTE_FAILED` | The backend declined to quote; the message can be shown to the user. |
| `POLICY_BLOCKED` · `NOT_EXECUTABLE` | Your `ClientPolicy` refused, or the reply has nothing to execute. |
| `UNSAFE_REQUEST` | A signing guard refused. Treat as a security event. |
| `EXECUTION_FAILED` | Submission was refused or the transaction failed on-chain. |
| `SUBMIT_UNKNOWN` | **The submission may have gone through** — see Reliability. |
| `TIMEOUT` | Status polling ran out; the SuperTx may still land. |
| `ABORTED` | Cancelled through an `AbortSignal`. |

The subpaths have their own errors: `@leviosasdk/sdk/giwa` — `PlanError`, `ExecutionError`, `DeploymentError`, `MissingKeyError`, `BrowserKeyError`; `@leviosasdk/sdk/wallet` — `KeyShareError`.

### Reliability

- **Timeouts.** Every API call has one (`timeoutMs`, default 30 s). Streams stay open once they start.
- **Retries.** Reads retry on network errors, timeouts, 429 and 5xx with backoff that honours `Retry-After` (`retries`, default 2).
- **No double execution.** Every submission that moves funds or places an order carries an `Idempotency-Key`, one per action. If the answer is lost, the SDK retries with the same key and the backend replies from its record instead of executing again. If it still gets no answer, the call fails with `SUBMIT_UNKNOWN` and the conversation marks the action `unknown`: show "may have gone through — checking", and running the same action again is safe (it reuses the key).
- **Cancellation.** `signal` reaches sign-in, quotes, submissions, polling and reads.
- **Session token.** `browserTokenStore()` keeps the token in `localStorage`, readable by any script on your origin (XSS). Prefer the default in-memory store where re-signing on reload is acceptable.

```ts
import { isLeviosaError } from '@leviosasdk/sdk';
if (isLeviosaError(e, 'USER_REJECTED')) return;   // the user cancelled — not an error to report
```

## Partner keys

Keys are issued per wallet partner, on request through [leviosaai.com/developers](https://leviosaai.com/developers):

- **`pk_…` (publishable)** ships in your app. The backend checks that it is used from one of your registered browser origins; native apps send no `Origin` header and aren't affected by that check. Traffic is rate-limited per partner. Partner traffic always requires the user's own session, and a request can't act for an address other than the signed-in one.
- **`sk_…` (secret)** stays on your servers. It only works on `/api/partner/*` (for example `GET /api/partner/me`) and is refused from browsers.

Wallet traffic gets the wallet surface. Consumer-app-only content is removed. Intent names arrive canonical.

## `@leviosasdk/sdk/giwa`

> `createIntentParser` holds an LLM provider secret (a Claude key) and must run on your server. In a browser it throws `BrowserKeyError` unless you pass `dangerouslyAllowBrowser: true` (local prototypes, or a `baseUrl` proxy that holds the real key). The default Claude model is `claude-opus-5-5`; pass `model: 'claude-haiku-4-5-20251001'` for lower latency.

This entry point is a separate pipeline that runs on GIWA Sepolia (chain 91342),
where the policy is enforced by the chain rather than by a server.

```ts
import { createIntentParser, planIntent, precheckPlan, batchTypedData, Eip7702RelayAdapter } from '@leviosasdk/sdk/giwa';

const parser = createIntentParser({ provider: 'claude', apiKey: process.env.LLM_KEY! });
const { intent } = await parser.parse('영희한테 5600원 보내줘', { system: SYSTEM_PROMPT });
const plan = await planIntent(intent!, { deployment, account, resolver, krwPerEth, nonce, deadline });
const verdict = precheckPlan(plan, policyState);          // explains a refusal before the signature prompt
const signature = await wallet.signTypedData(batchTypedData({ account, plan }));
await adapter.submitBatch(account, plan, signature);      // the relayer pays gas
```

- **`maxOutflowKrw` is signed, not just checked.** The amount the user saw is bound into the batch. If a planner inflates it, the batch reverts even when the tier limit would allow the larger amount.
- **A swap without a quote is refused** (`MISSING_QUOTE`). The planner never defaults `minOut` to zero.
- **`chainId: 0` authorizations are rejected**, because a delegation signed for chain 0 can be replayed on every chain.
- **`verifyingContract` is the user's EOA.** Under EIP-7702 the delegate's code runs with `address(this)` equal to the EOA.
- **`precheckPlan` mirrors the contract; it is not a gate.** `LeviosaDelegate` is the authority. If the two drift apart, refusals are explained less accurately, but enforcement is unchanged.

The contracts are tested but not audited.

## `@leviosasdk/sdk/launchpad`

One interface over 18 GIWA launchpads and DEXes (Giwater and Ammora through adapters): read a market, quote a trade by
simulating it, and build the batch, with the platform fee in the same transaction.
Testnet only and unaudited. See the [whitepaper](https://leviosaai.com/paper) for every venue and its listed functions.

```ts
import { loadLaunchpadNetwork, planLaunchBuy, quoteBuy, readMarket, readTokenInfo } from '@leviosasdk/sdk/launchpad';

const network = loadLaunchpadNetwork(registryJson, routerAddress);
const market = await readMarket(client, network, 'gamapad', token);
const quote = await quoteBuy(client, network, market, { account, ethIn, feeBps: 3 });
const plan = planLaunchBuy({
  network, market, account, krwPerEth, nonce, deadline,
  token: await readTokenInfo(client, token),
  ethIn, feeBps: 3, expectedTokensOut: quote.amountOut,
});
```

A launch token has no on-chain price, so the floor in the order is what protects a
trade. Before signing, check the numbers you show against the bytes you sign:

```ts
import { batchMatchesTrade } from '@leviosasdk/sdk/launchpad';

if (!batchMatchesTrade(plan.steps, plan.launch)) throw new Error('Do not sign this.');
```

### Regenerating ABIs

```bash
(cd ../contracts && forge build)
python3 scripts/genabi.py   # rewrites src/giwa/abi.ts from out/**
```

## Scripts

| command | |
|---|---|
| `pnpm build` | compile to `dist/` |
| `pnpm test` | vitest |
| `pnpm typecheck` | `tsc --noEmit` |
