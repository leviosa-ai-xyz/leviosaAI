import { encodeFunctionData, getAddress, isAddress, stringToHex, type Address, type Hex } from 'viem';
import { leviosaDelegateAbi, leviosaSavingsVaultAbi, mockKrwAbi, miniV3ManagerAbi } from './abi.js';
import { NATIVE_ASSET, requireAddress, type Deployment } from './addresses.js';
import type { Action, AssetSymbol, Intent, Venue } from './intent.js';

/** One entry in the batch handed to `LeviosaDelegate.execute`. */
export interface Call {
  to: Address;
  value: bigint;
  data: Hex;
}

/** A {@link Call} plus the label the confirmation screen shows for it. */
export interface PlanStep extends Call {
  label: string;
}

export interface ResolvedRecipient {
  address: Address;
  /** Display name, when the user referred to a contact rather than an address. */
  label?: string;
  verified?: boolean;
  blacklisted?: boolean;
}

/**
 * Turns whatever the user called someone into an address.
 *
 * This is the seam where GIWA's UP.ID goes once it ships. Until then it is a
 * lookup over the demo's registered contacts — the point is that it is a
 * *lookup*, never a generation, so an address the resolver has never seen
 * cannot enter a plan.
 */
export interface RecipientResolver {
  resolve(input: string): Promise<ResolvedRecipient | null>;
}

export interface SwapQuote {
  /** Output the pool actually returned for this input, from `quoteExactInputSingle`. */
  amountOut: bigint;
}

export interface PlanContext {
  deployment: Deployment;
  /** The user's EOA — the account the delegate runs inside. */
  account: Address;
  resolver: RecipientResolver;
  /** KRW (18dp) per whole ETH, from `KrwOracle`. Prices native-ETH movements. */
  krwPerEth: bigint;
  nonce: bigint;
  /** Unix seconds. A plan the user sits on must expire, not execute later. */
  deadline: bigint;
  /** Outflow above which the UI demands a second factor. From `PolicyRegistry`. */
  stepUpKrw?: bigint;
  /** Swap slippage tolerance. Defaults to 1%. */
  slippageBps?: number;
  /** Required for swaps — see {@link planIntent}. */
  swapQuote?: SwapQuote;
  /**
   * What "ETH" means in a transfer. `'native'` sends ether; `'token'` sends the
   * mWETH the account bought on the pool. Sponsored (4337) accounts hold no
   * ether at all, so they plan with `'token'`. Defaults to `'native'`.
   */
  ethAsset?: 'native' | 'token';
  /** KRW (18dp) per whole token, from `KrwOracle`. Needed to price token amounts given in won. */
  tokenKrwPerUnit?: { mweth?: bigint; mwbtc?: bigint };
  /** The account's registered exchange deposit addresses (on-chain deposit book). */
  depositAddresses?: Partial<Record<Venue, Address>>;
  /** Savings vault shares the account holds, for "withdraw everything". */
  savingsShares?: bigint;
}

/** What a launchpad trade does, for the confirmation screen and the ledger. */
export interface LaunchTradeInfo {
  side: 'buy' | 'sell';
  /** Display name. */
  launchpad: string;
  token: Address;
  symbol: string;
  decimals: number;
  /** ETH sent on a buy; ETH expected on a sale. */
  ethAmount: bigint;
  /** Platform fee, in wei. */
  feeWei: bigint;
  feeBps: number;
  /** Tokens expected on a buy; tokens sold on a sale. */
  tokenAmount: bigint;
  /** The signed floor: tokens on a buy, ETH on a sale. */
  minOut: bigint;
  slippageBps: number;
}

export interface ExecutionPlan {
  planId: string;
  action: Action;
  /** One line of Korean describing the whole batch, shown before signing. */
  summary: string;
  steps: PlanStep[];
  assets: Address[];
  /**
   * The ceiling the user is asked to authorise, in KRW (18dp).
   *
   * This is signed along with the calls and enforced on-chain. Tier limits alone
   * would let a planner that mis-parsed "5,600원" as "560,000원" through, so long
   * as it stayed under the daily cap. Binding the number the user actually saw
   * closes the gap between what was confirmed and what executes.
   */
  maxOutflowKrw: bigint;
  requires2fa: boolean;
  nonce: bigint;
  deadline: bigint;
  recipient?: ResolvedRecipient;
  /** Set on launchpad trades. */
  launch?: LaunchTradeInfo;
}

export type PlanErrorCode =
  | 'UNRESOLVED_RECIPIENT'
  | 'MISSING_AMOUNT'
  | 'MISSING_RECIPIENT'
  | 'MISSING_QUOTE'
  | 'UNSUPPORTED_ACTION'
  | 'UNSUPPORTED_PAIR'
  | 'NO_DEPOSIT_ADDRESS'
  | 'NOTHING_SAVED';

export class PlanError extends Error {
  readonly code: PlanErrorCode;
  constructor(code: PlanErrorCode, message: string) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
  }
}

const WAD = 10n ** 18n;
const BPS = 10_000n;
const DEFAULT_SLIPPAGE_BPS = 100n;

/** Actions that move value and therefore produce a batch. */
const EXECUTABLE_ACTIONS: readonly Action[] = [
  'transfer',
  'swap',
  'exchange_deposit',
  'register_deposit_address',
  'savings_deposit',
  'savings_withdraw',
  'launch_buy',
  'launch_sell',
];

export function isExecutableAction(action: Action): boolean {
  return EXECUTABLE_ACTIONS.includes(action);
}

/**
 * Builds the batch for an intent.
 *
 * Read-only intents (balance, limit, ledger) never reach here — they are
 * answered from state, and calling this with one is a programming error rather
 * than a user error.
 */
export async function planIntent(intent: Intent, ctx: PlanContext): Promise<ExecutionPlan> {
  switch (intent.action) {
    case 'transfer':
      return planTransfer(intent, ctx);
    case 'swap':
      return planSwap(intent, ctx);
    case 'exchange_deposit':
      return planExchangeDeposit(intent, ctx);
    case 'register_deposit_address':
      return planRegisterDepositAddress(intent, ctx);
    case 'savings_deposit':
      return planSavingsDeposit(intent, ctx);
    case 'savings_withdraw':
      return planSavingsWithdraw(intent, ctx);
    default:
      throw new PlanError(
        'UNSUPPORTED_ACTION',
        `"${intent.action}" does not move value, so it has no batch to plan.`,
      );
  }
}

// --- transfer --------------------------------------------------------------

async function planTransfer(intent: Intent, ctx: PlanContext): Promise<ExecutionPlan> {
  const recipient = await resolveRecipient(intent.recipient, ctx);
  return planSend(intent, ctx, recipient, 'transfer');
}

/**
 * The value-moving half shared by a transfer and an exchange deposit: they
 * differ only in how the recipient is found.
 */
function planSend(
  intent: Intent,
  ctx: PlanContext,
  recipient: ResolvedRecipient,
  action: 'transfer' | 'exchange_deposit',
): ExecutionPlan {
  const asset = intent.asset ?? 'KRW';
  const to = recipient.label ?? short(recipient.address);
  const verb = action === 'exchange_deposit' ? 'Deposit' : 'Send';

  const token = tokenFor(asset, ctx, action);
  if (token) {
    const address = requireAddress(ctx.deployment, token.key);
    const amount = tokenAmount(intent, token);
    const outflowKrw = (amount * token.krwPerUnit) / 10n ** BigInt(token.decimals);
    return finalise({
      ctx,
      action,
      summary: `${verb} ${formatAsset(amount, token.decimals)} ${token.symbol} to ${to}`,
      steps: [
        {
          label: `${verb} ${formatAsset(amount, token.decimals)} ${token.symbol}`,
          to: address,
          value: 0n,
          data: encodeFunctionData({ abi: mockKrwAbi, functionName: 'transfer', args: [recipient.address, amount] }),
        },
      ],
      assets: [address],
      maxOutflowKrw: outflowKrw,
      recipient,
    });
  }

  if (asset === 'KRW') {
    const amount = requireKrwAmount(intent);
    const krw = requireAddress(ctx.deployment, 'krw');

    const step: PlanStep = {
      label: `${verb} ${formatKrw(amount)}`,
      to: krw,
      value: 0n,
      data: encodeFunctionData({
        abi: mockKrwAbi,
        functionName: 'transfer',
        args: [recipient.address, amount],
      }),
    };

    return finalise({
      ctx,
      action,
      summary: `${verb} ${formatKrw(amount)} to ${to}`,
      steps: [step],
      assets: [krw],
      maxOutflowKrw: amount,
      recipient,
    });
  }

  // Native ETH. The amount may arrive either as wei or as the won value the
  // user spoke, so accept both and convert through the oracle rate.
  const wei = intent.amountRaw
    ? BigInt(intent.amountRaw)
    : krwToWei(requireKrwAmount(intent), ctx.krwPerEth);
  const outflowKrw = weiToKrw(wei, ctx.krwPerEth);

  const step: PlanStep = {
    label: `Send ${formatEth(wei)} ETH`,
    to: recipient.address,
    value: wei,
    // Empty calldata: the delegate reads a bare value transfer as "`to` is the
    // counterparty", which is what puts it through the Verified Transfer check.
    data: '0x',
  };

  return finalise({
    ctx,
    action,
    summary: `${verb} ${formatEth(wei)} ETH to ${to}`,
    steps: [step],
    assets: [NATIVE_ASSET],
    maxOutflowKrw: outflowKrw,
    recipient,
  });
}

// --- swap ------------------------------------------------------------------

/**
 * Which pool and token a KRW purchase of each asset routes through.
 *
 * The mock tokens, not the real WETH9 predeploy: both sides of the mock pools
 * are mintable, so they carry 5억원 of depth — the real KRW/WETH9 pool is
 * capped by the testnet faucet and prices a demo-sized swap absurdly.
 * `decimals` matters because mWBTC runs at 8, not 18; every output amount and
 * its display formatting must scale by the asset's own decimals.
 */
const BUY_TARGETS = {
  ETH: { token: 'mweth', pool: 'krwMwethPool', decimals: 18, symbol: 'ETH' },
  WETH: { token: 'mweth', pool: 'krwMwethPool', decimals: 18, symbol: 'WETH' },
  BTC: { token: 'mwbtc', pool: 'krwMwbtcPool', decimals: 8, symbol: 'BTC' },
} as const;

async function planSwap(intent: Intent, ctx: PlanContext): Promise<ExecutionPlan> {
  const from = intent.asset ?? 'KRW';
  const to = intent.targetAsset ?? (from === 'KRW' ? 'ETH' : 'KRW');

  if (!ctx.swapQuote) {
    // Without a live quote there is no honest minimum-output, and a swap with
    // `minOut = 0` is an unbounded loss the outflow cap would not catch — the
    // KRW leaves as authorised, the ETH just never arrives.
    throw new PlanError('MISSING_QUOTE', 'A swap needs a quote from MiniV3Manager before it can be planned.');
  }

  const krw = requireAddress(ctx.deployment, 'krw');
  const weth = requireAddress(ctx.deployment, 'weth9');
  const manager = requireAddress(ctx.deployment, 'miniV3Manager');

  const slippage = BigInt(ctx.slippageBps ?? Number(DEFAULT_SLIPPAGE_BPS));
  const minOut = (ctx.swapQuote.amountOut * (BPS - slippage)) / BPS;

  if (from === 'KRW') {
    if (!(to in BUY_TARGETS)) {
      throw new PlanError('UNSUPPORTED_PAIR', `No pool exists for KRW → ${to}.`);
    }
    const target = BUY_TARGETS[to as keyof typeof BUY_TARGETS];
    const token = requireAddress(ctx.deployment, target.token);
    const pool = requireAddress(ctx.deployment, target.pool);

    const amountIn = requireKrwAmount(intent);
    const steps: PlanStep[] = [
      {
        label: '스왑 승인',
        to: krw,
        value: 0n,
        data: encodeFunctionData({
          abi: mockKrwAbi,
          functionName: 'approve',
          // Exact-amount approval, not max. The manager is no allowed spender,
          // so any allowance left after the swap fails the dangling-approval check.
          args: [manager, amountIn],
        }),
      },
      {
        label: `Swap ${formatKrw(amountIn)} → ${target.symbol}`,
        to: manager,
        value: 0n,
        data: encodeFunctionData({
          abi: miniV3ManagerAbi,
          functionName: 'exactInputSingle',
          args: [pool, krw, amountIn, minOut, ctx.account],
        }),
      },
    ];

    return finalise({
      ctx,
      action: 'swap',
      summary: `Buy ${target.symbol} with ${formatKrw(amountIn)} (at least ${formatAsset(minOut, target.decimals)} ${target.symbol})`,
      steps,
      assets: [krw, token],
      maxOutflowKrw: amountIn,
    });
  }

  if (from !== 'ETH' && from !== 'WETH') {
    throw new PlanError('UNSUPPORTED_PAIR', `Cannot swap from ${from}.`);
  }
  if (to !== 'KRW') {
    throw new PlanError('UNSUPPORTED_PAIR', `Only the KRW/WETH pool exists; cannot swap ${from} to ${to}.`);
  }

  // The sell side keeps the real-WETH pool: native ETH can be wrapped into
  // WETH9 but not into the mock token, so this is the only pair a sell can use.
  const pool = requireAddress(ctx.deployment, 'krwWethPool');

  const amountIn = intent.amountRaw
    ? BigInt(intent.amountRaw)
    : krwToWei(requireKrwAmount(intent), ctx.krwPerEth);

  const steps: PlanStep[] = [];
  const assets: Address[] = [krw, weth];

  if (from === 'ETH') {
    // The pool only knows WETH, so native ETH is wrapped first. The native leg
    // is what the delegate measures as the outflow; the WETH round-trips to
    // zero within the batch and contributes nothing.
    steps.push({
      label: `Wrap ${formatEth(amountIn)} ETH`,
      to: weth,
      value: amountIn,
      data: encodeFunctionData({ abi: WETH9_DEPOSIT_ABI, functionName: 'deposit', args: [] }),
    });
    assets.push(NATIVE_ASSET);
  }

  steps.push(
    {
      label: '스왑 승인',
      to: weth,
      value: 0n,
      data: encodeFunctionData({ abi: mockKrwAbi, functionName: 'approve', args: [manager, amountIn] }),
    },
    {
      label: `Swap ${formatEth(amountIn)} WETH → KRW`,
      to: manager,
      value: 0n,
      data: encodeFunctionData({
        abi: miniV3ManagerAbi,
        functionName: 'exactInputSingle',
        args: [pool, weth, amountIn, minOut, ctx.account],
      }),
    },
  );

  const outflowKrw = weiToKrw(amountIn, ctx.krwPerEth);

  return finalise({
    ctx,
    action: 'swap',
    summary: `Swap ${formatEth(amountIn)} ${from} for won (at least ${formatKrw(minOut)})`,
    steps,
    assets,
    maxOutflowKrw: outflowKrw,
  });
}

// --- exchange deposit ----------------------------------------------------------

const VENUE_LABEL: Record<Venue, string> = { upbit: 'Upbit' };

/**
 * A transfer to the user's own exchange deposit address. The address comes from
 * the account's on-chain deposit book — registering one takes 2FA — never from
 * the message, so "업비트로 보내줘" cannot be steered to someone else.
 */
async function planExchangeDeposit(intent: Intent, ctx: PlanContext): Promise<ExecutionPlan> {
  const venue = intent.venue ?? 'upbit';
  const address = ctx.depositAddresses?.[venue];
  if (!address) {
    throw new PlanError(
      'NO_DEPOSIT_ADDRESS',
      `No ${VENUE_LABEL[venue]} deposit address is registered for this account yet.`,
    );
  }
  const recipient: ResolvedRecipient = { address, label: `${VENUE_LABEL[venue]} deposit address`, verified: true };
  return planSend(intent, ctx, recipient, 'exchange_deposit');
}

/**
 * Adds an exchange deposit address to the account's book. The address must be
 * typed literally — a label cannot resolve to a deposit address — and the
 * delegate refuses the call without a step-up co-signature, so this plan always
 * asks for 2FA.
 */
function planRegisterDepositAddress(intent: Intent, ctx: PlanContext): ExecutionPlan {
  const venue = intent.venue ?? 'upbit';
  if (!intent.recipient) {
    throw new PlanError('MISSING_RECIPIENT', `Which ${VENUE_LABEL[venue]} deposit address should be registered?`);
  }
  if (!isAddress(intent.recipient)) {
    throw new PlanError(
      'UNRESOLVED_RECIPIENT',
      `"${intent.recipient}" is not an address. A deposit address has to be pasted in full.`,
    );
  }
  const address = getAddress(intent.recipient);
  return finalise({
    ctx,
    action: 'register_deposit_address',
    summary: `Register ${VENUE_LABEL[venue]} deposit address ${short(address)}`,
    steps: [
      {
        label: `Register ${VENUE_LABEL[venue]} deposit address`,
        to: ctx.account,
        value: 0n,
        data: encodeFunctionData({
          abi: leviosaDelegateAbi,
          functionName: 'registerDepositAddress',
          args: [address, stringToHex(venue, { size: 32 })],
        }),
      },
    ],
    assets: [],
    maxOutflowKrw: 0n,
    recipient: { address, label: `${VENUE_LABEL[venue]} deposit address` },
    forceStepUp: true,
  });
}

// --- savings -----------------------------------------------------------------

function planSavingsDeposit(intent: Intent, ctx: PlanContext): ExecutionPlan {
  if ((intent.asset ?? 'KRW') !== 'KRW') {
    throw new PlanError('UNSUPPORTED_PAIR', 'Savings take KRW only.');
  }
  const amount = requireKrwAmount(intent);
  const krw = requireAddress(ctx.deployment, 'krw');
  const vault = requireAddress(ctx.deployment, 'savingsVault');
  return finalise({
    ctx,
    action: 'savings_deposit',
    summary: `Save ${formatKrw(amount)}`,
    steps: [
      {
        label: 'Approve savings deposit',
        to: krw,
        value: 0n,
        // Exact amount: `deposit` consumes it, so no allowance outlives the batch.
        data: encodeFunctionData({ abi: mockKrwAbi, functionName: 'approve', args: [vault, amount] }),
      },
      {
        label: `Save ${formatKrw(amount)}`,
        to: vault,
        value: 0n,
        data: encodeFunctionData({
          abi: leviosaSavingsVaultAbi,
          functionName: 'deposit',
          args: [amount, ctx.account],
        }),
      },
    ],
    assets: [krw],
    // The delegate counts the KRW leaving for the vault as outflow — it cannot
    // tell a savings deposit from a payment, and should not have to.
    maxOutflowKrw: amount,
  });
}

function planSavingsWithdraw(intent: Intent, ctx: PlanContext): ExecutionPlan {
  const krw = requireAddress(ctx.deployment, 'krw');
  const vault = requireAddress(ctx.deployment, 'savingsVault');
  const account = ctx.account;

  if (intent.amountKrw) {
    const amount = requireKrwAmount(intent);
    return finalise({
      ctx,
      action: 'savings_withdraw',
      summary: `Withdraw ${formatKrw(amount)} from savings`,
      steps: [
        {
          label: `Withdraw ${formatKrw(amount)}`,
          to: vault,
          value: 0n,
          data: encodeFunctionData({
            abi: leviosaSavingsVaultAbi,
            functionName: 'withdraw',
            args: [amount, account, account],
          }),
        },
      ],
      assets: [krw],
      maxOutflowKrw: 0n,
    });
  }

  const shares = ctx.savingsShares ?? 0n;
  if (shares === 0n) throw new PlanError('NOTHING_SAVED', 'There is nothing in savings to withdraw.');
  return finalise({
    ctx,
    action: 'savings_withdraw',
    summary: 'Withdraw all savings (including interest)',
    steps: [
      {
        label: 'Withdraw all savings',
        to: vault,
        value: 0n,
        data: encodeFunctionData({
          abi: leviosaSavingsVaultAbi,
          functionName: 'redeem',
          args: [shares, account, account],
        }),
      },
    ],
    assets: [krw],
    maxOutflowKrw: 0n,
  });
}

// --- tokens ------------------------------------------------------------------

interface TokenInfo {
  key: 'mweth' | 'mwbtc';
  symbol: string;
  decimals: number;
  krwPerUnit: bigint;
}

/**
 * The token behind an asset symbol, or null for KRW / native ether. BTC is
 * always the mWBTC token. ETH is the mWETH token for sponsored accounts (which
 * hold no ether) and for exchange deposits (the pool is where the user's ETH
 * came from).
 */
function tokenFor(asset: AssetSymbol, ctx: PlanContext, action: 'transfer' | 'exchange_deposit'): TokenInfo | null {
  const tokenEth = action === 'exchange_deposit' || ctx.ethAsset === 'token' || asset === 'WETH';
  if (asset === 'BTC') return tokenInfo('mwbtc', 'BTC', 8, ctx);
  if ((asset === 'ETH' || asset === 'WETH') && tokenEth) return tokenInfo('mweth', asset, 18, ctx);
  return null;
}

function tokenInfo(key: TokenInfo['key'], symbol: string, decimals: number, ctx: PlanContext): TokenInfo {
  const krwPerUnit = ctx.tokenKrwPerUnit?.[key];
  if (!krwPerUnit || krwPerUnit <= 0n) {
    throw new PlanError('MISSING_QUOTE', `No KRW price for ${symbol}; pass tokenKrwPerUnit.${key}.`);
  }
  return { key, symbol, decimals, krwPerUnit };
}

/** Raw token units: taken as given, or converted from won at the oracle price (rounded down). */
function tokenAmount(intent: Intent, token: TokenInfo): bigint {
  const amount = intent.amountRaw
    ? BigInt(intent.amountRaw)
    : (requireKrwAmount(intent) * 10n ** BigInt(token.decimals)) / token.krwPerUnit;
  if (amount <= 0n) throw new PlanError('MISSING_AMOUNT', 'Amount must be positive.');
  return amount;
}

/** WETH9's `deposit()` is not part of the ERC-20 surface. */
const WETH9_DEPOSIT_ABI = [
  { type: 'function', name: 'deposit', inputs: [], outputs: [], stateMutability: 'payable' },
] as const;

// --- helpers ---------------------------------------------------------------

async function resolveRecipient(input: string | undefined, ctx: PlanContext): Promise<ResolvedRecipient> {
  if (!input) {
    throw new PlanError('MISSING_RECIPIENT', 'The intent has no recipient to send to.');
  }

  if (isAddress(input)) {
    const address = getAddress(input);
    // Still ask the resolver, so a literal address gets its label and its
    // verified/blacklisted status attached for the confirmation screen.
    const known = await ctx.resolver.resolve(address);
    return known ?? { address };
  }

  const resolved = await ctx.resolver.resolve(input);
  if (!resolved) {
    // The one thing the planner must never do is fill this in itself. A
    // plausible-looking address is worse than no address: it executes.
    throw new PlanError(
      'UNRESOLVED_RECIPIENT',
      `"${input}" is not a known contact and is not an address. Refusing to guess one.`,
    );
  }
  return resolved;
}

function requireKrwAmount(intent: Intent): bigint {
  if (!intent.amountKrw) {
    throw new PlanError('MISSING_AMOUNT', 'The intent has no amount.');
  }
  const amount = BigInt(intent.amountKrw);
  if (amount <= 0n) {
    throw new PlanError('MISSING_AMOUNT', 'Amount must be positive.');
  }
  return amount;
}

function finalise(args: {
  ctx: PlanContext;
  action: Action;
  summary: string;
  steps: PlanStep[];
  assets: Address[];
  maxOutflowKrw: bigint;
  recipient?: ResolvedRecipient;
  /** The delegate demands step-up for this batch regardless of amount. */
  forceStepUp?: boolean;
}): ExecutionPlan {
  const { ctx, maxOutflowKrw } = args;
  const stepUp = ctx.stepUpKrw;

  return {
    planId: crypto.randomUUID(),
    action: args.action,
    summary: args.summary,
    steps: args.steps,
    assets: dedupe(args.assets),
    maxOutflowKrw,
    requires2fa: args.forceStepUp === true || (stepUp !== undefined && stepUp > 0n && maxOutflowKrw >= stepUp),
    nonce: ctx.nonce,
    deadline: ctx.deadline,
    ...(args.recipient ? { recipient: args.recipient } : {}),
  };
}

function dedupe(assets: Address[]): Address[] {
  return [...new Set(assets.map((a) => getAddress(a)))];
}

/** The contract-facing view of a plan: the `Call[]` without the UI labels. */
export function toCalls(plan: ExecutionPlan): Call[] {
  return plan.steps.map(({ to, value, data }) => ({ to, value, data }));
}

export function krwToWei(krw: bigint, krwPerEth: bigint): bigint {
  if (krwPerEth <= 0n) throw new PlanError('MISSING_AMOUNT', 'krwPerEth must be positive.');
  return (krw * WAD) / krwPerEth;
}

export function weiToKrw(wei: bigint, krwPerEth: bigint): bigint {
  return (wei * krwPerEth) / WAD;
}

/** ₩1,234,567 — KRW base units are 18dp, so whole won is the integer part. */
export function formatKrw(amount: bigint): string {
  const whole = amount / WAD;
  return `₩${whole.toLocaleString('en-US')}`;
}

function formatEth(wei: bigint): string {
  return formatAsset(wei, 18);
}

/** Trimmed decimal for an asset amount in its own base units — mWBTC is 8dp. */
function formatAsset(amount: bigint, decimals: number): string {
  const s = (Number(amount) / 10 ** decimals).toFixed(6);
  return s.replace(/0+$/, '').replace(/\.$/, '');
}

function short(address: Address): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
