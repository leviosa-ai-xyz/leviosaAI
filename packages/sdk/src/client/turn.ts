import type { Action, GenerateResult, Proposal, Turn, UnsupportedKind } from './types.js';

export const CHAIN_NAMES: Readonly<Record<string, string>> = {
  '1': 'Ethereum',
  '10': 'Optimism',
  '56': 'BSC',
  '100': 'Gnosis',
  '137': 'Polygon',
  '143': 'Monad',
  '999': 'HyperEVM',
  '8453': 'Base',
  '42161': 'Arbitrum',
  '43114': 'Avalanche',
  '59144': 'Linea',
  '534352': 'Scroll',
};

export function chainName(id: string | number): string {
  return CHAIN_NAMES[String(id)] ?? String(id);
}

/** Internal wrappers are shown as the asset people think in: cbBTC → BTC, WETH → ETH. */
export function displaySymbol(sym?: string): string {
  if (!sym) return '';
  const l = sym.toLowerCase();
  if (l === 'cbbtc' || l === 'wbtc' || l === 'btc') return 'BTC';
  if (l === 'weth' || l === 'eth') return 'ETH';
  if (l === 'wpol' || l === 'pol' || l === 'matic') return 'POL';
  if (l === 'wbnb' || l === 'bnb') return 'BNB';
  return sym.toUpperCase();
}

export function proposalTitle(p: Proposal): string {
  const { intent } = p;
  const asset = displaySymbol(intent.asset);
  const target = displaySymbol(intent.targetAsset);
  const amount = intent.amount ?? '';
  if (asset && target) return `${intent.intent} ${asset} → ${target}`;
  if (asset && amount) return `${intent.intent} ${amount} ${asset}`;
  if (asset) return `${intent.intent} ${asset}`;
  return intent.intent;
}

function chainIdOf(chain: string): number | null {
  const n = Number(chain);
  if (Number.isFinite(n) && n > 0) return n;
  const hit = Object.entries(CHAIN_NAMES).find(([, name]) => name.toLowerCase() === chain.toLowerCase());
  return hit ? Number(hit[0]) : null;
}

let seq = 0;
function actionId(prefix: string): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}`;
}

function unsupportedKind(r: GenerateResult): UnsupportedKind | undefined {
  if (r.bithumbDeposit) return 'exchange-deposit';
  return undefined;
}

/**
 * Backend reply → `Turn`. `request` is the user's sentence; SuperTx quotes are
 * regenerated from it at execution time, so it travels with the action.
 */
export function toTurn(r: GenerateResult, request: string): Turn {
  const base: Turn = {
    text: r.message ?? (r.success ? '' : (r.error ?? '')),
    yieldTable: r.yieldTable?.length ? r.yieldTable : undefined,
    actionCards: r.actionCards?.filter((c) => c.type !== 'prediction'),
    quickReplies: r.quickReplies?.length ? r.quickReplies : undefined,
    suggestions: r.suggestedActions?.length ? r.suggestedActions : undefined,
    limitReached: r.limitReached || undefined,
    raw: r,
  };
  if (base.actionCards && base.actionCards.length === 0) base.actionCards = undefined;

  if (r.xyzOrder) {
    const o = r.xyzOrder;
    return { ...base, text: base.text || o.description, action: { kind: 'xyz-order', id: actionId('xyz'), title: o.description, order: o } };
  }
  if (r.xyzCancelOrder) {
    const c = r.xyzCancelOrder;
    return { ...base, action: { kind: 'xyz-cancel', id: actionId('xcx'), title: `Cancel open orders · ${c.displayName}`, cancel: c } };
  }
  if (r.xyzSendAsset) {
    const t = r.xyzSendAsset;
    return { ...base, text: base.text || t.reason, action: { kind: 'xyz-send-asset', id: actionId('xsa'), title: `${t.amount} USDC → xyz collateral`, transfer: t } };
  }

  if (r.bridge2Deposit) {
    const d = r.bridge2Deposit;
    return { ...base, action: { kind: 'bridge2-deposit', id: actionId('b2'), title: `${d.amount} USDC → Hyperliquid`, deposit: d } };
  }
  if (r.fusionBridgeDeposit) {
    const d = r.fusionBridgeDeposit;
    return { ...base, action: { kind: 'fusion-deposit', id: actionId('fus'), title: `${d.inputAmount} USDC · ${d.sourceChainName} → ${d.vaultName} (${d.destChainName})`, deposit: d } };
  }
  if (r.merklClaim?.hasUnclaimed) {
    return { ...base, action: { kind: 'merkl-claim', id: actionId('mkl'), title: 'Merkl rewards', claim: r.merklClaim } };
  }

  const unsupported = unsupportedKind(r);
  if (unsupported) return { ...base, unsupported };

  // HyperEVM has no EIP-7702, so a HyperCore deposit from it is one plain transaction, not a SuperTx.
  const hcd = r.proposal?.intent?.intent === 'hypercore_deposit' ? r.proposal : undefined;
  if (hcd && hcd.steps[0]) {
    const step = hcd.steps[0];
    const amount = hcd.intent.amount;
    const asset = hcd.intent.asset?.toUpperCase();
    return {
      ...base,
      action: {
        kind: 'hypercore-deposit',
        id: actionId('hcd'),
        title: [amount, asset].filter(Boolean).join(' ') + ' → HyperCore',
        deposit: { to: step.to, calldata: step.calldata, amount, asset, description: step.description },
      },
    };
  }

  if (r.hypercoreOrder) {
    return { ...base, text: base.text || r.hypercoreOrder.description, action: { kind: 'perp-order', id: actionId('perp'), title: r.hypercoreOrder.description, order: r.hypercoreOrder } };
  }
  if (r.hypercoreWithdraw) {
    const w = r.hypercoreWithdraw;
    return { ...base, action: { kind: 'perp-withdraw', id: actionId('wd'), title: `${w.amount} USDC → ${w.targetChain}`, withdraw: w } };
  }

  const proposals = r.proposals ?? (r.proposal ? [r.proposal] : []);
  if (proposals.length > 0) {
    const steps = proposals.flatMap((p) => p.steps);
    const ids = [...new Set(steps.map((s) => chainIdOf(String(s.chain))).filter((n): n is number => n !== null))];
    const first = proposals[0]!;
    const action: Action = {
      kind: 'supertx',
      id: actionId('stx'),
      title: proposalTitle(first),
      request,
      proposals,
      steps,
      chainIds: ids.length ? ids : [8453],
      intent: first.intent,
      followUp: r.followUpAction,
    };
    return { ...base, action };
  }
  return base;
}
