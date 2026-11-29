/**
 * Canonical intent names — what `ClientPolicy.allowIntents` / `blockIntents`
 * match against, and what `intentName(action)` returns.
 *
 * The backend's parser may label an action with any alias its strategies
 * accept ("send", "cross_chain_transfer", "아베 출금"…). A policy written as
 * `allowIntents: [INTENTS.transfer]` has to hold for every one of them, so the
 * SDK folds aliases into these names before a policy ever sees them.
 */
export const INTENTS = {
  transfer: 'transfer',
  bridge: 'bridge',
  /** Consumer-app spot trades. The wallet surface doesn't produce these (spot isn't offered to wallets). */
  swap: 'swap',
  morphoDeposit: 'morpho deposit',
  morphoWithdraw: 'morpho withdraw',
  aaveWithdraw: 'aave withdraw',
  compoundWithdraw: 'compound withdraw',
  /** Open a Hyperliquid crypto perp. */
  perpOpen: 'hypercore_order',
  perpClose: 'hypercore_close',
  /** Hyperliquid → EVM chain. */
  perpWithdraw: 'hypercore_withdraw',
  /** Into HyperCore — Bridge2 from Arbitrum, or from HyperEVM. */
  hypercoreDeposit: 'hypercore_deposit',
  /** Open a stock / index / commodity / FX perp (Hyperliquid xyz dex). */
  stockPerpOpen: 'xyz_order',
  stockPerpClose: 'xyz_close',
  stockPerpCancel: 'xyz_cancel',
  stockPerpCollateral: 'xyz_send_asset',
  fusionDeposit: 'fusion_deposit',
  merklClaim: 'merkl_claim',
} as const;

export type IntentName = (typeof INTENTS)[keyof typeof INTENTS];

/**
 * Every alias the backend's strategies accept, folded to its canonical name.
 * Mirrors leviosa-llm `src/strategies/*.json`. Aave / Compound *deposits* are
 * not listed: the backend plans every deposit into Morpho.
 */
const ALIASES: Record<string, IntentName> = {
  send: 'transfer',
  send_token: 'transfer',
  cross_chain_transfer: 'bridge',
  transfer_to_chain: 'bridge',
  'morpho supply': 'morpho deposit',
  '모르포 예치': 'morpho deposit',
  '모르포 넣기': 'morpho deposit',
  'morpho에 예치': 'morpho deposit',
  '모르포 출금': 'morpho withdraw',
  '모르포에서 출금': 'morpho withdraw',
  'morpho 인출': 'morpho withdraw',
  '모르포 회수': 'morpho withdraw',
  '모르포 인출': 'morpho withdraw',
  '아베 출금': 'aave withdraw',
  '아베에서 출금': 'aave withdraw',
  '아베 회수': 'aave withdraw',
  '아베 인출': 'aave withdraw',
  '아베 빼기': 'aave withdraw',
  'compound v3 withdraw': 'compound withdraw',
  '컴파운드 출금': 'compound withdraw',
  '컴파운드에서 출금': 'compound withdraw',
  '컴파운드 회수': 'compound withdraw',
  '컴파운드 인출': 'compound withdraw',
};

/** An intent label from the backend, folded to its canonical name. Unknown labels pass through lower-cased. */
export function canonicalIntent(label: string | undefined | null): string {
  const l = (label ?? '').trim().toLowerCase();
  return ALIASES[l] ?? l;
}
