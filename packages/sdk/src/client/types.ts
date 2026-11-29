/**
 * Wire types for the Leviosa API, and the public shapes the client turns them
 * into. Field names on the wire types mirror the backend exactly; the public
 * types (Turn, Action, ExecutionResult) are what integrators program against.
 */

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

/* ---------------------------------------------------------------------------
 * Balances
 * ------------------------------------------------------------------------- */

export interface ChainBalance {
  usdc: string;
  usdt: string;
  usdce?: string;
  cbbtc?: string;
  weth?: string;
  link?: string;
  aero?: string;
}

export interface LendingPosition {
  protocol: 'aave-v3' | 'compound-v3' | 'morpho-blue';
  asset: 'USDC';
  balance: string;
  deposited?: string;
  yield?: string;
  yieldPct?: string;
  withdrawable?: string;
  apy?: string;
  vaultName?: string;
}

export interface Balances {
  address: string;
  /** Keyed by chain id ("8453", "42161", …). Amounts are decimal strings. */
  chains: Record<string, ChainBalance>;
  totals: { usdc: string; usdt: string; btc: string; eth: string; link: string; aero: string; usd: string };
  prices?: { btc: string; eth: string; link: string; aero: string };
  lending: Record<string, { positions: LendingPosition[]; totalUsd: string }>;
  lendingTotal: string;
}

export interface PerpPosition {
  asset: string;
  assetIndex: number;
  side: 'long' | 'short';
  size: string;
  entryPrice: string;
  markPrice: string;
  unrealizedPnl: string;
  leverage: number;
  liquidationPrice: string;
  marginUsed: string;
}

/* ---------------------------------------------------------------------------
 * Chat
 * ------------------------------------------------------------------------- */

export interface HistoryTurn {
  role: 'user' | 'model';
  text: string;
}

export type ActionCard =
  | { type: 'yield'; protocol: string; asset: string; apy: string; risk: 'low' | 'medium' | 'high'; tvl?: string; description?: string; action: string }
  | { type: 'swap'; fromAsset: string; toAsset: string; rate?: string; priceImpact?: string; action: string }
  | { type: 'bridge'; asset: string; fromChain: string; toChain: string; fee?: string; estimatedTime?: string; action: string }
  | { type: 'prediction'; title: string; yesPercent: number; noPercent: number; endDate?: string; volume?: string; action: string };

export interface YieldRow {
  protocol: string;
  chain: string;
  asset: string;
  apy: string;
  apyBreakdown?: string;
  tvl: string;
  tvlUsd?: number;
  safety?: 'safe' | 'moderate' | 'caution';
  /** True when this vault can be deposited into through Leviosa. */
  appSupported: boolean;
  /** The sentence to send to deposit into it. */
  depositAction?: string;
  vaultName?: string;
}

export interface QuickReply {
  label: string;
  message: string;
}

export interface Suggestion {
  icon: string;
  label: string;
  query: string;
}

export interface Intent {
  intent: string;
  asset?: string;
  targetAsset?: string;
  amount?: string;
  sourceChain?: string;
  targetChain?: string;
  targetAddress?: string;
  protocol?: string;
}

export interface ProposalStep {
  step: number;
  chain: string;
  to: string;
  calldata: string;
  value: string;
  description: string;
}

export interface Proposal {
  id: string;
  intent: Intent;
  steps: ProposalStep[];
  totalSteps: number;
  estimatedGas: string;
  createdAt: string;
  /** Set on a buy (USDC → BTC/ETH/…): recorded after execution for cost basis. */
  purchase?: { token: string; displaySymbol: string; costUsdc: number; received: number; chainId: string };
  /** Set on a sell: the backend reduces the cost basis proportionally. */
  sale?: { token: string; displaySymbol: string; soldAmount: number; chainId: string };
}

export interface TypedDataPayload {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface PerpOrderData {
  typedData: TypedDataPayload;
  nonce: number;
  action: unknown;
  description: string;
  asset: string;
  assetIndex: number;
  side: string;
  size: string;
  leverage: number;
  isClose?: boolean;
}

export interface PerpWithdrawData {
  typedData: TypedDataPayload;
  nonce: number;
  action: unknown;
  amount: string;
  destination: string;
  targetChain: string;
}

/** A Hyperliquid xyz-dex order (stocks, indices, commodities, FX) — built and signed client-side. */
export interface XyzOrderData {
  /** Market short name, e.g. "TSLA", "SKHX", "GOLD". */
  shortName: string;
  isBuy: boolean;
  size: string;
  /** Limit price for the IOC market order (mark ± slippage), set by the backend. */
  price: string;
  leverage: number;
  isMarket: boolean;
  description: string;
  markPx: string;
  reduceOnly?: boolean;
  isClose?: boolean;
  /** Take-profit / stop-loss trigger prices, attached to an opening order. */
  tp?: string;
  sl?: string;
  /** Conditional entry: the order rests as a trigger and enters when the price is reached. */
  entryTrigger?: { triggerPx: string; tpsl: 'tp' | 'sl' };
}

export interface XyzCancelData {
  shortName: string;
  /** True for a coin perp (cancel by `assetIndex`), false for an xyz market. */
  isCoin: boolean;
  assetIndex: number;
  displayName: string;
}

export interface XyzSendAssetData {
  /** USDC to move from the main HyperCore account to the xyz dex. */
  amount: string;
  reason: string;
  /** The original request, to be asked again once the collateral has moved. */
  followUpMessage: string;
}

/** Arbitrum USDC → HyperCore through Hyperliquid's Bridge2, executed as a SuperTx. */
export interface Bridge2DepositData {
  /** USDC, human units. */
  amount: string;
  /** USDC, 6-decimal integer string. */
  amountWei: string;
  deadline: number;
  bridge2Address: string;
  usdcAddress: string;
}

/** HyperEVM → HyperCore: one plain transaction on HyperEVM (chain 999 has no EIP-7702). */
export interface HyperCoreDepositData {
  /** The HyperCore system address for the token. */
  to: string;
  calldata: string;
  amount?: string;
  asset?: string;
  description: string;
}

/** Bridge to another chain and deposit into a Morpho vault, in one signature. */
export interface FusionDepositData {
  sourceChainName: string;
  destChainName: string;
  vaultName: string;
  inputAmount: string;
  sourceChainId: number;
  destChainId: number;
  quoteParams: {
    ownerAddress: string;
    sourceChainId: number;
    destChainId: number;
    sourceToken: string;
    destToken: string;
    vaultAddress: string;
    /** USDC, 6-decimal integer string. */
    inputAmount: string;
  };
  ready?: { expectedOutput?: string; feeUsd?: string; hashToSign: string; chainIds: number[]; __sdkQuote: unknown };
  needsAuthorization?: { templates: AuthorizationRequest[] };
}

export interface MerklReward {
  token: { address: string; symbol: string; decimals: number; price?: number };
  totalAmount: string;
  unclaimed: string;
  unclaimedFormatted: string;
  unclaimedUsd?: string;
  distributor: string;
  proofs: string[];
  chainId: number;
}

/** Merkl rewards across chains; one claim transaction per chain with `tx`. */
export interface MerklClaimData {
  chains: { chainId: number; chainName: string; rewards: MerklReward[]; tx: { to: string; calldata: string; chainId: number } | null }[];
  hasUnclaimed: boolean;
}

/** `POST /api/generate` body, and the `action` event of the stream. */
export interface GenerateResult {
  success: boolean;
  proposal?: Proposal;
  proposals?: Proposal[];
  message?: string;
  actionCards?: ActionCard[];
  yieldTable?: YieldRow[];
  suggestedActions?: Suggestion[];
  quickReplies?: QuickReply[];
  followUpAction?: { label: string; query: string; hint?: string };
  hypercoreOrder?: PerpOrderData;
  hypercoreWithdraw?: PerpWithdrawData;
  xyzOrder?: XyzOrderData;
  xyzCancelOrder?: XyzCancelData;
  xyzSendAsset?: XyzSendAssetData;
  bridge2Deposit?: Bridge2DepositData;
  fusionBridgeDeposit?: FusionDepositData;
  bithumbDeposit?: { inputAmountDisplay: string; sourceChainName: string };
  merklClaim?: MerklClaimData;
  limitReached?: boolean;
  error?: string;
}

/* ---------------------------------------------------------------------------
 * Public shapes
 * ------------------------------------------------------------------------- */

/** A multi-step, possibly multi-chain transaction executed as one Biconomy MEE SuperTx. */
export interface SupertxAction {
  kind: 'supertx';
  id: string;
  /** Human-readable, e.g. "transfer 1 USDC". */
  title: string;
  /** The sentence the plan came from — quotes are regenerated from it on execute. */
  request: string;
  proposals: Proposal[];
  steps: ProposalStep[];
  chainIds: number[];
  intent: Intent;
  followUp?: { label: string; query: string; hint?: string };
}

/** A Hyperliquid perp order (open or close). */
export interface PerpOrderAction {
  kind: 'perp-order';
  id: string;
  title: string;
  order: PerpOrderData;
}

/** A withdrawal from Hyperliquid back to an EVM chain. */
export interface PerpWithdrawAction {
  kind: 'perp-withdraw';
  id: string;
  title: string;
  withdraw: PerpWithdrawData;
}

/** A Hyperliquid stock/index/commodity perp order: open (with optional TP/SL or conditional entry) or close. */
export interface XyzOrderAction {
  kind: 'xyz-order';
  id: string;
  title: string;
  order: XyzOrderData;
}

/** Cancel open (e.g. conditional-entry) orders on one market. */
export interface XyzCancelAction {
  kind: 'xyz-cancel';
  id: string;
  title: string;
  cancel: XyzCancelData;
}

/** Move USDC collateral from the main HyperCore account to the xyz dex. */
export interface XyzSendAssetAction {
  kind: 'xyz-send-asset';
  id: string;
  title: string;
  transfer: XyzSendAssetData;
}

export interface Bridge2DepositAction {
  kind: 'bridge2-deposit';
  id: string;
  title: string;
  deposit: Bridge2DepositData;
}

export interface HyperCoreDepositAction {
  kind: 'hypercore-deposit';
  id: string;
  title: string;
  deposit: HyperCoreDepositData;
}

export interface FusionDepositAction {
  kind: 'fusion-deposit';
  id: string;
  title: string;
  deposit: FusionDepositData;
}

export interface MerklClaimAction {
  kind: 'merkl-claim';
  id: string;
  title: string;
  claim: MerklClaimData;
}

export type Action =
  | SupertxAction
  | PerpOrderAction
  | PerpWithdrawAction
  | XyzOrderAction
  | XyzCancelAction
  | XyzSendAssetAction
  | Bridge2DepositAction
  | HyperCoreDepositAction
  | FusionDepositAction
  | MerklClaimAction;

/**
 * Backend card kinds the SDK recognises but does not execute: deposits to a
 * centralised exchange belong to the Leviosa consumer app, not to wallets. The
 * turn still carries the explanation text.
 */
export type UnsupportedKind = 'exchange-deposit';

/** One assistant reply, normalised. */
export interface Turn {
  /** Markdown. May be empty when the reply is only a card. */
  text: string;
  /** Present when the reply can be executed — show it, confirm, then `execute`. */
  action?: Action;
  unsupported?: UnsupportedKind;
  yieldTable?: YieldRow[];
  actionCards?: ActionCard[];
  quickReplies?: QuickReply[];
  suggestions?: Suggestion[];
  /** The free daily chat quota on the backend is used up. */
  limitReached?: boolean;
  /** The untouched backend payload, for anything not surfaced above. */
  raw?: GenerateResult;
}

/* ---------------------------------------------------------------------------
 * Execution
 * ------------------------------------------------------------------------- */

export type ExecutionStage =
  | 'quoting'
  | 'authorizing'
  | 'signing'
  | 'submitting'
  | 'pending'
  | 'confirmed'
  | 'failed';

export interface ExecutionStatus {
  stage: ExecutionStage;
  /** For `authorizing`: which EIP-7702 authorization of how many, and on which chain. */
  authorization?: { index: number; total: number; chainId: number };
  /** For perp orders: which of the two signatures (leverage, order). */
  signature?: { index: number; total: number };
  quote?: QuoteSummary;
  supertxHash?: string;
  explorerLinks?: string[];
  error?: string;
}

export interface QuoteSummary {
  /** Gas fee charged in USDC, e.g. "0.4200". */
  feeUsd?: string;
  expectedOutput?: string;
  minReceived?: string;
  priceImpact?: string;
  slippagePct?: string;
}

export interface ExecutionResult {
  kind: Action['kind'];
  /** `submitted` when `wait: false` and the SuperTx has not been polled to completion. */
  status: 'confirmed' | 'submitted';
  quote?: QuoteSummary;
  supertxHash?: string;
  explorerLinks?: string[];
  /** MEE explorer page for the SuperTx. */
  explorerUrl?: string;
  orderId?: string;
  /** Hyperliquid fill for `xyz-order`: `filled` (IOC executed), `resting` (conditional entry placed). */
  fill?: { status: 'filled' | 'resting' | 'submitted'; oid?: number; filledSz?: string; avgPx?: string };
  /** Plain transactions sent by the wallet (HyperCore deposit, Merkl claims). */
  txHashes?: { chainId: number; hash: string }[];
  /** For `xyz-cancel`: order ids cancelled. Empty when there was nothing to cancel. */
  cancelled?: number[];
  /**
   * For `xyz-send-asset`: the original request. Ask it again to get the order
   * the collateral was moved for — `Conversation` does this automatically.
   */
  followUpMessage?: string;
  /** Non-fatal issues, e.g. a perp order placed at the current leverage because updating it failed. */
  warnings?: string[];
}

/* ---------------------------------------------------------------------------
 * Wire: SuperTx
 * ------------------------------------------------------------------------- */

export interface AuthorizationRequest {
  address: Address;
  chainId: number;
  nonce: number;
}

export interface SignedAuthorization extends AuthorizationRequest {
  r: Hex;
  s: Hex;
  yParity: number;
  v?: string;
}

export interface SupertxQuoteResponse extends QuoteSummary {
  success: boolean;
  needsAuthorization?: boolean;
  authorizations?: { address: string; chainId: number; nonce: number }[];
  quote?: Record<string, unknown>;
  error?: string;
}

export interface SupertxStatusResponse {
  success: boolean;
  transactionStatus?: 'SUCCESS' | 'MINING' | 'MINED_SUCCESS' | 'MINED_FAIL' | 'FAILED' | 'PENDING' | 'UNKNOWN';
  isFinalised?: boolean;
  explorerLinks?: string[];
  userOps?: { chainId: string; executionStatus: string; executionError?: string }[];
  error?: string;
}
