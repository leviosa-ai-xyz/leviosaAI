/**
 * `@leviosasdk/sdk` — natural-language execution for wallets.
 *
 * The root entry is the client a wallet ships: chat, actions, signing and
 * execution against the Leviosa API. The GIWA on-chain policy stack (intent
 * schema, planner, EIP-7702 delegate adapter) lives at `@leviosasdk/sdk/giwa`.
 */
export {
  Leviosa,
  LEVIOSA_API_URL,
  ZERO_ADDRESS,
  type LeviosaConfig,
  type AskOptions,
  type ExecuteOptions,
  type TokenStore,
} from './client/leviosa.js';

export {
  Conversation,
  type ActionState,
  type ActionStatus,
  type ConversationListener,
  type ConversationMessage,
  type ConversationOptions,
} from './client/conversation.js';

export {
  fromViemAccount,
  fromEip1193,
  type LeviosaSigner,
  type TransactionRequest,
  type Eip1193Provider,
  type Eip1193SignerOptions,
} from './client/signer.js';

export { LeviosaError, isLeviosaError, isUserRejection, type LeviosaErrorCode } from './client/errors.js';

export { checkPolicy, outflowUsd, intentName, type ClientPolicy, type PolicyContext, type PolicyReason, type PolicyVerdict, type UsdPrices } from './client/policy.js';

export { messages, type Locale, type Messages } from './client/messages.js';

export { INTENTS, canonicalIntent, type IntentName } from './client/intents.js';

export { browserTokenStore, memoryTokenStore } from './client/tokenStore.js';

export {
  TRUSTED_7702_DELEGATES,
  HYPERCORE_BRIDGE2,
  CANONICAL_USDC,
  MERKL_DISTRIBUTORS,
  assertTrustedDelegate,
  assertHyperCoreSystemAddress,
  assertAllowed,
} from './client/guards.js';

export { toTurn, chainName, displaySymbol, proposalTitle, CHAIN_NAMES } from './client/turn.js';

export { readEvents, type StreamEvent } from './client/stream.js';

export {
  Hyperliquid,
  HYPERLIQUID_API,
  actionHash,
  agentTypedData,
  buildXyzOrderAction,
  msgpackEncode,
  type XyzMarket,
  type HlOrderResult,
  type HlCancelResult,
} from './client/hyperliquid.js';

export type * from './client/types.js';
