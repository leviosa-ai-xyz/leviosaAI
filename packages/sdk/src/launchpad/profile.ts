import type { LaunchpadId } from './networks.js';

/** What a launchpad is, independent of any one token. */
export interface LaunchpadProfile {
  website: string | null;
  /** `curve`: a bonding curve first. `pool`: a DEX pool from the first block. */
  model: 'curve' | 'pool';
  /**
   * Whether a full curve moves the token to a DEX pool, where it keeps trading.
   * False where there is no curve, and where no migrator is set so the market closes at the target.
   */
  graduates: boolean;
  /** Whether the contract that holds the money has source on the explorer. */
  verifiedSource: boolean;
  /** Powers and failure modes worth knowing before trading here. */
  risks: readonly string[];
}

/**
 * Read from each launchpad's contracts on GIWA Sepolia. Addresses change at
 * mainnet, so re-check these then: a launchpad can ship different contracts.
 */
export const LAUNCHPAD_PROFILES: Readonly<Record<LaunchpadId, LaunchpadProfile>> = {
  gamapad: {
    website: null,
    model: 'curve',
    graduates: true,
    verifiedSource: true,
    risks: ['No external audit found. The fee policy owner can change the base fee, up to the cap each trade signs.'],
  },
  deuslaunch: {
    website: 'https://testnet.deuslaunch.com',
    model: 'pool',
    graduates: false,
    verifiedSource: true,
    risks: ['The factory owner can change launch fees and configs. Buys are limited for two blocks after launch.'],
  },
  jakdupump: {
    website: null,
    model: 'pool',
    graduates: false,
    verifiedSource: true,
    risks: ['The factory owner can pause new launches, though not trading on existing pools.'],
  },
  joseon: {
    website: 'https://joseon.fun',
    model: 'curve',
    graduates: true,
    verifiedSource: true,
    risks: ['Curve fees are 2% each way, among the highest here.'],
  },
  floor1: {
    website: 'https://www.floor1.fun',
    model: 'curve',
    graduates: false,
    verifiedSource: false,
    risks: [
      'The market contract has no published source. Its app is password-gated, and its quote API was down when checked.',
      'No migrator is set, so a token reaching 5 ETH stops trading in both directions and its ETH stays in the market.',
    ],
  },
  notus: {
    website: null,
    model: 'curve',
    graduates: false,
    verifiedSource: true,
    risks: [
      'The owner can raise the fee to 5%. No migrator is set on GIWA, so a token that graduates has no market. Notus has dropped GIWA from its menu.',
    ],
  },
  gasok: {
    website: 'https://gasok.fun',
    model: 'pool',
    graduates: false,
    verifiedSource: false,
    risks: ['Contracts are unverified. Most of its 300,000+ tokens are automated launches with little real trading.'],
  },
  giwamarkets: {
    website: 'https://giwa.markets',
    model: 'curve',
    graduates: true,
    verifiedSource: false,
    risks: ['The pump is unverified, so its signatures come from its own frontend. Tokens stay locked to the curve until graduation.'],
  },
  giwadotfun: {
    website: 'https://giwadotfun.org',
    model: 'curve',
    graduates: true,
    verifiedSource: false,
    risks: [
      'The owner can withdraw the ETH backing every curve with withdrawNative. LP tokens go to the deployer, who has removed liquidity on this router before.',
    ],
  },
  giwatools: {
    website: null,
    model: 'curve',
    graduates: false,
    verifiedSource: false,
    risks: [
      'Graduation is broken: no DEX is configured, so a token reaching 24 ETH stops trading and its ETH stays stuck. Its website does not resolve.',
    ],
  },
  gamalaunchpad: {
    website: 'https://launch.gamatiles.com',
    model: 'curve',
    graduates: true,
    verifiedSource: true,
    risks: [
      'Not related to Gamapad on-chain. Its first two contracts had curves so small that about 0.006 ETH graduated one; the later ones graduate at 4.2 ETH. It has shipped seven launch contracts so far.',
      'The owner can raise the curve fee to 5% and change who receives it, and a recipient that refuses ETH would stop every curve trade. Its DEX router is unverified.',
      'Tokens from the second launch contract pay a 1% tax on every pool trade, which goes to the fee recipient.',
      "Tokens from the later contracts trade only through their launchpad, even after graduating, and pay its 1% fee plus a creator fee of up to 10% that the creator sets.",
    ],
  },
  naruswap: {
    website: null,
    model: 'pool',
    graduates: false,
    verifiedSource: true,
    risks: [
      'Not an open launchpad: tokens come only from its operator, who attests every issuer and has issued all 39 itself. Their metadata marks them as seed tokens.',
      'The issuer keeps the LP tokens and most of the supply, 60% of HYANGNO. It has withdrawn the liquidity of 20 tokens, and fresh tokens reuse 19 of those tickers.',
    ],
  },
  ammora: {
    website: null,
    model: 'curve',
    graduates: true,
    verifiedSource: false,
    risks: [
      'Ammora has redeployed its contracts on GIWA several times, and only the latest factory is traded here, with tAMM, its own token, in the pool it opened for it. Its signatures come from its published SDK.',
      'A migrated pool holds very little ETH and refuses a trade that would move its price out of range, so anything but a tiny order fails.',
    ],
  },
  giwater: {
    website: null,
    model: 'pool',
    graduates: false,
    verifiedSource: false,
    risks: [
      'A DEX, not a launchpad: anyone can open a pool for any token, so a pool here says nothing about who made the token.',
      'Contracts are unverified PancakeSwap Infinity deployments. Only pools paired with ETH and without a hook are traded.',
    ],
  },
  custos: {
    website: 'https://www.custosfinance.xyz',
    model: 'curve',
    graduates: false,
    verifiedSource: false,
    risks: [
      'Unverified on the explorer, though its bytecode matches the web app’s own artifact. It has no owner and no fee, and nothing can change it.',
      'A curve never graduates or closes, and a sale pays out at most the ETH that launch has raised, so a thin launch has little way out.',
      'Most of its 3,500 launches came in one burst and never traded. Without a fee, trades are cheap to sandwich: the floor on every order matters.',
    ],
  },
  vorda: {
    website: 'https://vorda.io',
    model: 'curve',
    graduates: true,
    verifiedSource: true,
    risks: [
      'The owner, or a guardian it names, can pause every curve, and only the owner unpauses: a paused curve can be neither bought nor sold. Its V2 router is unverified.',
      'Each creator sets a fee of up to 4% for itself at launch, on top of Vorda\'s 1%, on every curve trade. With Leviosa\'s 0.03% each way, a round trip on a 3.5% creator\'s curve returns about 91% of what went in.',
      'A sold-out curve moves to Vorda\'s V2 fork with its LP burned. If that move fails the token stops trading, and the owner may then finish it through any adapter it chooses, which receives the curve\'s ETH.',
    ],
  },
  gamawin: {
    website: 'https://gama.win',
    model: 'curve',
    graduates: true,
    verifiedSource: false,
    risks: [
      'Not the Gamapad listed here: a separate deployment from November 2026, whose contracts are unverified. Its signatures come from its own web app.',
      'A creator can set a tax of its own on every trade, and it keeps applying after graduation, on top of the pool\'s 1% and Gama.win\'s 1%.',
      'On the curve one buy takes at most a set share of the supply, 2% so far, and a bigger buy fails rather than fills in part.',
    ],
  },
  soom: {
    website: 'https://www.soom.fun',
    model: 'pool',
    graduates: false,
    verifiedSource: true,
    risks: [
      'New and small: 10 launches and about 70 trades in its first three days, with about 4 ETH in its pools. Tokens open at a 0.01 ETH market cap, so a small buy moves the price a lot.',
      'The owner, a single key, sets only the terms of future launches: their fee range (5% at most), Soom\'s share of it (50% at most), the snipe tax and the modules on offer. A live launch keeps its fee, split and modules, and its liquidity is locked with no way out.',
      'Soom sees every Leviosa wallet as one trader, the router. A launch that admits only Dojang-verified buyers refuses them while its gate lasts, a wallet cap is shared by all of them, and an extra fee for unverified wallets applies to every one.',
      'Each launch picks its own fee, up to 3% so far, and its modules can raise a trade\'s total to 10%, sales included. Buys in a launch\'s first 10 seconds also pay a snipe tax that starts at 99% and halves every second.',
    ],
  },
};
