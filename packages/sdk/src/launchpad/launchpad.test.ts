import { readFileSync } from 'node:fs';
import {
  ContractFunctionRevertedError,
  decodeFunctionData,
  getContractAddress,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  erc20Abi,
  getAddress,
  parseEther,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { leviosaLaunchRouterAbi } from '../giwa/abi.js';
import { PlanError } from '../giwa/planner.js';
import {
  gamaCurveAbi,
  gamaFactoryAbi,
  gamaLaunchpadAbi,
  gamaRouterAbi,
  giwaPumpAbi,
  giwaPumpPoolAbi,
  giwadotfunAbi,
  jakduFactoryAbi,
  joseonRegistryAbi,
  naruFactoryAbi,
  notusAbi,
  swapRouter02Abi,
  swapRouterAbi,
  v2FactoryAbi,
  v2PairAbi,
  v2RouterAbi,
  v3PoolAbi,
  ammoraAdapterAbi,
  ammoraCurveAbi,
  ammoraFactoryAbi,
  ammoraRouterAbi,
  infinityAdapterAbi,
  infinityPoolManagerAbi,
  gamaWinFactoryAbi,
  gamaWinRouterAbi,
  custosLaunchpadAbi,
  vordaLaunchpadAbi,
  soomFactoryAbi,
  soomHookAbi,
  soomRouterAbi,
  venueErrorsAbi,
} from './abi.js';
import {
  TRADE_TOPICS,
  decodeLaunchLog,
  decodePoolLog,
  decodeTradeLog,
  launchLogFilter,
  tradeRouters,
  traderBehindRouter,
  traderEvidenceFilter,
  type LaunchTrade,
  type RawLog,
} from './discover.js';
import {
  NotOnLaunchpadError,
  decodeV4Slot0,
  detectLaunchpad,
  giwaterPoolKeys,
  infinityPoolId,
  marketCapWei,
  readMarket,
  v4EthBelow,
  v4EthDepth,
  v4LiquidityKey,
  v4PoolId,
  v4Slot0Key,
  type LaunchMarket,
  type LaunchVenue,
} from './market.js';
import { loadLaunchpadNetwork, LAUNCHPAD_IDS } from './networks.js';
import { buySteps, sellSteps, splitFee } from './orders.js';
import { planLaunchBuy, planLaunchSell } from './plan.js';
import { LAUNCHPAD_PROFILES } from './profile.js';
import { LaunchTradeError, explainRevert } from './quote.js';
import { batchMatchesTrade, readLaunchBatch } from './readback.js';

const registry: unknown = JSON.parse(
  readFileSync(new URL('../../../contracts/deployments/launchpads.91342.json', import.meta.url), 'utf8'),
);
const ROUTER = getAddress('0x1778C45066221046285e13800E9cF9be1Fd68733');
const network = loadLaunchpadNetwork(registry, ROUTER);

const ACCOUNT = getAddress('0x1111111111111111111111111111111111111111');
const TOKEN = getAddress('0x2222222222222222222222222222222222222222');
const CURVE = getAddress('0x3333333333333333333333333333333333333333');
const PAIR = getAddress('0x4444444444444444444444444444444444444444');
const DEADLINE = 1_800_000_000n;
const KRW_PER_ETH = 5_000_000n * 10n ** 18n;

function market(venue: LaunchVenue): LaunchMarket {
  return {
    launchpad: 'gamapad',
    token: TOKEN,
    phase: 'curve',
    progress: 0.5,
    priceWei: 1n,
    liquidityWei: 1n,
    venueFeeBps: 100,
    buyable: true,
    sellable: true,
    venue,
    notes: [],
  };
}

const ROUTED: readonly LaunchVenue[] = [
  { kind: 'gama-curve', curve: CURVE, maxTotalFeeBps: 200 },
  { kind: 'gama-pool', router: network.gamapad.dexRouter, maxTotalFeeBps: 200, dexProtocolFee: 0 },
  { kind: 'v3-router02', router: network.deuslaunch.dexRouter, fee: 10_000 },
  { kind: 'v3-router', router: network.jakdupump.dexRouter, fee: 10_000 },
  { kind: 'v2-router', router: network.joseon.dexRouter, weth: network.joseon.weth },
  { kind: 'joseon-curve', curve: CURVE },
  { kind: 'floor1', market: network.floor1.market },
  { kind: 'gm-pool', pool: CURVE, pump: network.giwamarkets.pump },
  { kind: 'giwatools', launchpad: network.giwatools.launchpad },
  { kind: 'gamalaunchpad', launchpad: network.gamalaunchpad.launchpads[1]! },
  { kind: 'v2-router-fot', router: network.gamalaunchpad.dexRouter, weth: network.weth },
  { kind: 'ammora-curve', adapter: network.ammora.adapter, curve: CURVE },
  { kind: 'ammora-pool', router: network.ammora.dexRouter, pool: PAIR },
  { kind: 'giwater', adapter: network.giwater.adapter, key: giwaterPoolKeys(network, TOKEN)[1]! },
  { kind: 'gamawin', router: network.gamawin.tradeRouter },
  { kind: 'custos', launchpad: network.custos.launchpad, id: 19 },
  { kind: 'vorda', launchpad: network.vorda.launchpad },
  { kind: 'soom', router: network.soom.router },
];

function buyOrder(venue: LaunchVenue, ethIn = parseEther('0.01'), minTokensOut = 5n) {
  const steps = buySteps({
    network,
    market: market(venue),
    symbol: 'TEST',
    account: ACCOUNT,
    ethIn,
    minTokensOut,
    feeBps: 100,
    deadline: DEADLINE,
  });
  const { args } = decodeFunctionData({ abi: leviosaLaunchRouterAbi, data: steps[0]!.data });
  return { steps, order: args![0] as { venue: Address; curveFactory: Address; data: Hex; minTokensOut: bigint; maxFeeBps: number; deadline: bigint } };
}

function sellOrder(venue: LaunchVenue, amount = 1_000n) {
  const steps = sellSteps({
    network,
    market: market(venue),
    symbol: 'TEST',
    decimals: 18,
    amount,
    minEthOut: 7n,
    feeBps: 0,
    expectedEthOut: 10n,
    deadline: DEADLINE,
  });
  const { args } = decodeFunctionData({ abi: leviosaLaunchRouterAbi, data: steps[1]!.data });
  return { steps, order: args![0] as { venue: Address; curveFactory: Address; data: Hex; minEthOut: bigint; amount: bigint } };
}

describe('loadLaunchpadNetwork', () => {
  it('covers every launchpad and a profile for each', () => {
    for (const id of LAUNCHPAD_IDS) {
      expect(network[id]).toBeDefined();
      expect(LAUNCHPAD_PROFILES[id].risks.length).toBeGreaterThan(0);
    }
    expect(network.router).toBe(ROUTER);
  });

  it('counts sixteen launchpads and two DEXes', () => {
    expect(LAUNCHPAD_IDS).toHaveLength(18);
  });

  it('refuses a registry with a malformed address', () => {
    const broken = structuredClone(registry) as { weth: string };
    broken.weth = '0x1234';
    expect(() => loadLaunchpadNetwork(broken, ROUTER)).toThrow();
  });
});

describe('splitFee', () => {
  it('rounds the fee down, as the router does', () => {
    expect(splitFee(parseEther('1'), 100)).toEqual({ fee: parseEther('0.01'), net: parseEther('0.99') });
    expect(splitFee(99n, 100)).toEqual({ fee: 0n, net: 99n });
  });
});

describe('buySteps', () => {
  it.each(ROUTED)('sends $kind through the router with the whole order signed', (venue) => {
    const ethIn = parseEther('0.01');
    const { steps, order } = buyOrder(venue, ethIn);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.to).toBe(ROUTER);
    expect(steps[0]!.value).toBe(ethIn);
    expect(order.minTokensOut).toBe(5n);
    expect(order.maxFeeBps).toBe(100);
    expect(order.deadline).toBe(DEADLINE);
  });

  it('asks the launchpad factory to vouch only for per-token venues', () => {
    expect(buyOrder(ROUTED[0]!).order.curveFactory).toBe(network.gamapad.factory);
    expect(buyOrder(ROUTED[5]!).order.curveFactory).toBe(network.joseon.factory);
    expect(buyOrder(ROUTED[7]!).order.curveFactory).toBe(network.giwamarkets.pump);
    expect(buyOrder(ROUTED[2]!).order.curveFactory).toBe(zeroAddress);
  });

  it('refuses partial fills on a Gamapad curve and caps its fee', () => {
    const { order } = buyOrder(ROUTED[0]!);
    const { args } = decodeFunctionData({ abi: gamaCurveAbi, data: order.data });
    expect(args).toEqual([1n, DEADLINE, false, 0n, 200]);
  });

  it('prices a Gamapad pool swap below the current price', () => {
    const { args } = decodeFunctionData({ abi: gamaRouterAbi, data: buyOrder(ROUTED[1]!).order.data });
    expect(args![0]).toBe(TOKEN);
    expect(args![5]).toBe(4295128740n);
  });

  it('swaps exactly what reaches a V3 router, pays the wallet and takes back any excess', () => {
    const ethIn = parseEther('0.01');
    const { order } = buyOrder(ROUTED[2]!, ethIn);
    const { functionName, args } = decodeFunctionData({ abi: swapRouter02Abi, data: order.data });
    expect(functionName).toBe('multicall');
    const [swap, refund] = args![0] as readonly Hex[];
    const decoded = decodeFunctionData({ abi: swapRouter02Abi, data: swap! });
    expect(decoded.functionName).toBe('exactInputSingle');
    const params = decoded.args![0] as { tokenIn: Address; tokenOut: Address; recipient: Address; amountIn: bigint };
    expect(params.tokenIn).toBe(network.weth);
    expect(params.tokenOut).toBe(TOKEN);
    expect(params.recipient).toBe(ACCOUNT);
    expect(params.amountIn).toBe(splitFee(ethIn, 100).net);
    expect(decodeFunctionData({ abi: swapRouter02Abi, data: refund! }).functionName).toBe('refundETH');
  });

  it('keeps the deadline inside the original SwapRouter struct', () => {
    const { args } = decodeFunctionData({ abi: swapRouterAbi, data: buyOrder(ROUTED[3]!).order.data });
    const [swap] = args![0] as readonly Hex[];
    const params = decodeFunctionData({ abi: swapRouterAbi, data: swap! }).args![0] as { deadline: bigint };
    expect(params.deadline).toBe(DEADLINE);
  });

  it('routes a V2 buy through the venue\'s own WETH to the wallet', () => {
    const { args } = decodeFunctionData({ abi: v2RouterAbi, data: buyOrder(ROUTED[4]!).order.data });
    expect(args![1]).toEqual([network.joseon.weth, TOKEN]);
    expect(args![2]).toBe(ACCOUNT);
  });

  it('sends a GamaLaunchpad buy to the launchpad that launched the token', () => {
    const { order } = buyOrder(ROUTED[9]!);
    expect(order.venue).toBe(network.gamalaunchpad.launchpads[1]);
    expect(order.curveFactory).toBe(zeroAddress);
    expect(decodeFunctionData({ abi: gamaLaunchpadAbi, data: order.data })).toMatchObject({ functionName: 'buy', args: [TOKEN, 1n] });
  });

  it('buys on an Ammora curve and on Giwater through the adapters, naming the wallet', () => {
    const curve = buyOrder(ROUTED[11]!).order;
    expect(curve.venue).toBe(network.ammora.adapter);
    expect(decodeFunctionData({ abi: ammoraAdapterAbi, data: curve.data })).toMatchObject({ functionName: 'buy', args: [ACCOUNT, 1n, CURVE] });

    const pool = buyOrder(ROUTED[12]!).order;
    expect(pool.venue).toBe(network.ammora.dexRouter);
    expect(decodeFunctionData({ abi: ammoraRouterAbi, data: pool.data })).toMatchObject({
      functionName: 'swapPoolExactInNative',
      args: [PAIR, 1n, ACCOUNT, DEADLINE, zeroAddress],
    });

    const giwater = buyOrder(ROUTED[13]!).order;
    expect(giwater.venue).toBe(network.giwater.adapter);
    const { functionName, args } = decodeFunctionData({ abi: infinityAdapterAbi, data: giwater.data });
    expect(functionName).toBe('buy');
    expect(args![0]).toBe(ACCOUNT);
    expect(args![2]).toMatchObject({ currency0: zeroAddress, currency1: TOKEN, hooks: zeroAddress, poolManager: network.giwater.poolManager, fee: 335 });
  });

  it('buys tAMM through Ammora\'s main router, the only one that trades its pool', () => {
    const [{ pool }] = network.ammora.mainPools as [{ pool: Address }];
    const { order } = buyOrder({ kind: 'ammora-pool', router: network.ammora.mainRouter, pool });
    expect(order.venue).toBe(network.ammora.mainRouter);
    expect(decodeFunctionData({ abi: ammoraRouterAbi, data: order.data }).args).toEqual([pool, 1n, ACCOUNT, DEADLINE, zeroAddress]);
  });

  it('buys on Gama.win with the net ETH in one launch hop, which pays its caller', () => {
    const { order } = buyOrder(ROUTED[14]!);
    expect(order.venue).toBe(network.gamawin.tradeRouter);
    expect(order.curveFactory).toBe(zeroAddress);
    const { functionName, args } = decodeFunctionData({ abi: gamaWinRouterAbi, data: order.data });
    expect(functionName).toBe('trade');
    expect(args![0]).toEqual({
      input: zeroAddress,
      output: TOKEN,
      amount: parseEther('0.0099'),
      // Gama.win refuses a zero floor; the real one is the router's.
      minimum: 1n,
      deadline: Number(DEADLINE),
      hops: [
        {
          launch: TOKEN,
          pool: { currency0: zeroAddress, currency1: zeroAddress, fee: 0, tickSpacing: 0, hooks: zeroAddress },
          manager: zeroAddress,
        },
      ],
    });
  });

  it('buys on Custos by launch id, paid to its caller', () => {
    const { order } = buyOrder(ROUTED[15]!);
    expect(order.venue).toBe(network.custos.launchpad);
    expect(decodeFunctionData({ abi: custosLaunchpadAbi, data: order.data })).toMatchObject({ functionName: 'buy', args: [19n, 1n] });
  });

  it('buys on Vorda by token, paid to its caller, naming no referrer', () => {
    const { order } = buyOrder(ROUTED[16]!);
    expect(order.venue).toBe(network.vorda.launchpad);
    expect(order.curveFactory).toBe(zeroAddress);
    expect(decodeFunctionData({ abi: vordaLaunchpadAbi, data: order.data })).toMatchObject({
      functionName: 'buy',
      args: [TOKEN, 1n, zeroAddress],
    });
  });

  it('buys on Soom through its router, paid to the wallet so it holds from the first block', () => {
    const { order } = buyOrder(ROUTED[17]!);
    expect(order.venue).toBe(network.soom.router);
    expect(order.curveFactory).toBe(zeroAddress);
    expect(decodeFunctionData({ abi: soomRouterAbi, data: order.data })).toMatchObject({
      functionName: 'buy',
      args: [TOKEN, 1n, ACCOUNT, DEADLINE],
    });
  });

  it('buys a graduated Vorda token on Vorda\'s V2 router, to the wallet', () => {
    const { order } = buyOrder({ kind: 'v2-router', router: network.vorda.dexRouter, weth: network.weth });
    expect(order.venue).toBe(network.vorda.dexRouter);
    const { functionName, args } = decodeFunctionData({ abi: v2RouterAbi, data: order.data });
    expect(functionName).toBe('swapExactETHForTokens');
    expect(args).toEqual([1n, [network.weth, TOKEN], ACCOUNT, DEADLINE]);
  });

  it('buys a taxed token the plain way, to the wallet, where the floor is measured', () => {
    const { functionName, args } = decodeFunctionData({ abi: v2RouterAbi, data: buyOrder(ROUTED[10]!).order.data });
    expect(functionName).toBe('swapExactETHForTokens');
    expect(args![2]).toBe(ACCOUNT);
  });

  it('pays a graduated GIWA.MARKETS pool buy to the wallet', () => {
    const { args } = decodeFunctionData({ abi: giwaPumpPoolAbi, data: buyOrder(ROUTED[7]!).order.data });
    expect(args).toEqual([1n, ACCOUNT]);
  });

  it.each([
    [{ kind: 'notus', launchpad: network.notus.launchpad }, notusAbi, 'buy'],
    [{ kind: 'gm-curve', pump: network.giwamarkets.pump }, giwaPumpAbi, 'buy'],
    [{ kind: 'gdf-curve', launchpad: network.giwadotfun.launchpad }, giwadotfunAbi, 'buyTokens'],
  ] as const)('pays the fee beside a direct $0.kind trade, with the floor on the venue', (venue, abi, name) => {
    const ethIn = parseEther('0.01');
    const steps = buySteps({
      network,
      market: market(venue),
      symbol: 'TEST',
      account: ACCOUNT,
      ethIn,
      minTokensOut: 5n,
      feeBps: 100,
      deadline: DEADLINE,
    });
    expect(steps).toHaveLength(2);
    const { fee, net } = splitFee(ethIn, 100);
    expect(steps[0]).toMatchObject({ to: ROUTER, value: fee });
    expect(decodeFunctionData({ abi: leviosaLaunchRouterAbi, data: steps[0]!.data }).functionName).toBe('payFee');
    expect(steps[1]!.value).toBe(net);
    const decoded = decodeFunctionData({ abi: abi as typeof notusAbi, data: steps[1]!.data });
    expect(decoded.functionName).toBe(name);
    expect(decoded.args).toEqual([TOKEN, 5n]);
    expect(steps[0]!.value + steps[1]!.value).toBe(ethIn);
  });

  it('skips the fee call when the fee rounds to zero', () => {
    const steps = buySteps({
      network,
      market: market({ kind: 'notus', launchpad: network.notus.launchpad }),
      symbol: 'TEST',
      account: ACCOUNT,
      ethIn: 50n,
      minTokensOut: 1n,
      feeBps: 100,
      deadline: DEADLINE,
    });
    expect(steps).toHaveLength(1);
  });
});

describe('sellSteps', () => {
  it.each(ROUTED)('approves the router for exactly the amount, then sells $kind', (venue) => {
    const { steps, order } = sellOrder(venue, 1_000n);
    expect(steps).toHaveLength(2);
    expect(steps[0]!.to).toBe(TOKEN);
    const approval = decodeFunctionData({ abi: erc20Abi, data: steps[0]!.data });
    expect(approval.functionName).toBe('approve');
    expect(approval.args).toEqual([ROUTER, 1_000n]);
    expect(steps[1]!.to).toBe(ROUTER);
    expect(order.amount).toBe(1_000n);
    expect(order.minEthOut).toBe(7n);
  });

  // The router refuses any other recipient, and `multicall` would hide one.
  it('sends V3 proceeds straight to the router, which unwraps them', () => {
    const swap02 = decodeFunctionData({ abi: swapRouter02Abi, data: sellOrder(ROUTED[2]!).order.data });
    expect(swap02.functionName).toBe('exactInputSingle');
    expect((swap02.args![0] as { recipient: Address }).recipient).toBe(ROUTER);

    const swap = decodeFunctionData({ abi: swapRouterAbi, data: sellOrder(ROUTED[3]!).order.data });
    expect(swap.functionName).toBe('exactInputSingle');
    expect((swap.args![0] as { recipient: Address }).recipient).toBe(ROUTER);
  });

  it('sells on Gama.win for ETH, which comes back to the router as its caller', () => {
    const { functionName, args } = decodeFunctionData({ abi: gamaWinRouterAbi, data: sellOrder(ROUTED[14]!).order.data });
    expect(functionName).toBe('trade');
    expect(args![0]).toMatchObject({ input: TOKEN, output: zeroAddress, amount: 1_000n, minimum: 1n, hops: [{ launch: TOKEN, manager: zeroAddress }] });
  });

  it('sells on Custos by launch id, with the deadline in the call', () => {
    expect(decodeFunctionData({ abi: custosLaunchpadAbi, data: sellOrder(ROUTED[15]!).order.data })).toMatchObject({
      functionName: 'sell',
      args: [19n, 1_000n, 1n, DEADLINE],
    });
  });

  it('sells on Vorda by token, naming no referrer, and a graduated token to the router through its V2 router', () => {
    expect(decodeFunctionData({ abi: vordaLaunchpadAbi, data: sellOrder(ROUTED[16]!).order.data })).toMatchObject({
      functionName: 'sell',
      args: [TOKEN, 1_000n, 1n, zeroAddress],
    });
    const pool = sellOrder({ kind: 'v2-router', router: network.vorda.dexRouter, weth: network.weth }).order;
    expect(pool.venue).toBe(network.vorda.dexRouter);
    expect(decodeFunctionData({ abi: v2RouterAbi, data: pool.data })).toMatchObject({
      functionName: 'swapExactTokensForETH',
      args: [1_000n, 1n, [TOKEN, network.weth], ROUTER, DEADLINE],
    });
  });

  it('sells on Soom through its router, which pulls from the router and pays it', () => {
    expect(decodeFunctionData({ abi: soomRouterAbi, data: sellOrder(ROUTED[17]!).order.data })).toMatchObject({
      functionName: 'sell',
      args: [TOKEN, 1_000n, 1n, ROUTER, DEADLINE],
    });
  });

  it('sends V2 and pool proceeds to the router', () => {
    expect(decodeFunctionData({ abi: v2RouterAbi, data: sellOrder(ROUTED[4]!).order.data }).args![3]).toBe(ROUTER);
    expect(decodeFunctionData({ abi: giwaPumpPoolAbi, data: sellOrder(ROUTED[7]!).order.data }).args![2]).toBe(ROUTER);
    expect(decodeFunctionData({ abi: ammoraAdapterAbi, data: sellOrder(ROUTED[11]!).order.data }).args).toEqual([ROUTER, 1_000n, 1n, CURVE]);
    expect(decodeFunctionData({ abi: ammoraRouterAbi, data: sellOrder(ROUTED[12]!).order.data }).args).toEqual([
      PAIR,
      TOKEN,
      1_000n,
      1n,
      ROUTER,
      DEADLINE,
      zeroAddress,
    ]);
    expect(decodeFunctionData({ abi: infinityAdapterAbi, data: sellOrder(ROUTED[13]!).order.data }).args![0]).toBe(ROUTER);
  });

  const direct = (venue: LaunchVenue, feeBps = 0) =>
    sellSteps({
      network,
      market: market(venue),
      symbol: 'TEST',
      decimals: 18,
      amount: 1_000n,
      minEthOut: 7n,
      feeBps,
      feeWei: splitFee(1_000_000n, feeBps).fee,
      deadline: DEADLINE,
    });

  it('sells a taxed token through the variant that pays out what the pair received', () => {
    const { functionName, args } = decodeFunctionData({ abi: v2RouterAbi, data: sellOrder(ROUTED[10]!).order.data });
    expect(functionName).toBe('swapExactTokensForETHSupportingFeeOnTransferTokens');
    expect(args![2]).toEqual([TOKEN, network.weth]);
    expect(args![3]).toBe(ROUTER);
  });

  it('approves a direct venue itself, which pulls the tokens', () => {
    const steps = direct({ kind: 'gm-curve', pump: network.giwamarkets.pump });
    expect(steps).toHaveLength(2);
    expect(decodeFunctionData({ abi: erc20Abi, data: steps[0]!.data }).args).toEqual([network.giwamarkets.pump, 1_000n]);
    expect(steps[1]!.to).toBe(network.giwamarkets.pump);
  });

  it('skips the approval on Giwadotfun, whose sale burns', () => {
    const steps = direct({ kind: 'gdf-curve', launchpad: network.giwadotfun.launchpad });
    expect(steps).toHaveLength(1);
    expect(decodeFunctionData({ abi: giwadotfunAbi, data: steps[0]!.data }).functionName).toBe('sellTokens');
  });

  it('pays a sell fee last on a direct venue, out of the proceeds', () => {
    const steps = direct({ kind: 'notus', launchpad: network.notus.launchpad }, 100);
    expect(steps).toHaveLength(3);
    expect(steps[2]).toMatchObject({ to: ROUTER, value: 10_000n });
  });
});

describe('planLaunchBuy', () => {
  const base = {
    network,
    market: market(ROUTED[0]!),
    token: { address: TOKEN, symbol: 'TEST', decimals: 18 },
    account: ACCOUNT,
    krwPerEth: KRW_PER_ETH,
    nonce: 3n,
    deadline: DEADLINE,
    feeBps: 100,
  };

  it('signs the ETH sent, priced as the delegate prices it', () => {
    const plan = planLaunchBuy({ ...base, ethIn: parseEther('0.01'), expectedTokensOut: 1_000n });
    expect(plan.action).toBe('launch_buy');
    expect(plan.maxOutflowKrw).toBe(50_000n * 10n ** 18n);
    expect(plan.assets).toEqual([]);
    expect(plan.nonce).toBe(3n);
  });

  it('puts the slippage floor in the signed order', () => {
    const plan = planLaunchBuy({ ...base, ethIn: parseEther('0.01'), expectedTokensOut: 10_000n, slippageBps: 500 });
    const { args } = decodeFunctionData({ abi: leviosaLaunchRouterAbi, data: plan.steps[0]!.data });
    expect((args![0] as { minTokensOut: bigint }).minTokensOut).toBe(9_500n);
    expect(plan.launch).toMatchObject({ side: 'buy', minOut: 9_500n, feeWei: parseEther('0.0001'), feeBps: 100 });
  });

  it('asks for a second factor at the step-up threshold', () => {
    const stepUpKrw = 50_000n * 10n ** 18n;
    expect(planLaunchBuy({ ...base, ethIn: parseEther('0.01'), expectedTokensOut: 1_000n, stepUpKrw }).requires2fa).toBe(true);
    expect(planLaunchBuy({ ...base, ethIn: parseEther('0.0099'), expectedTokensOut: 1_000n, stepUpKrw }).requires2fa).toBe(false);
  });

  it('refuses to plan without a real quote or amount', () => {
    expect(() => planLaunchBuy({ ...base, ethIn: 1n, expectedTokensOut: 0n })).toThrow(PlanError);
    expect(() => planLaunchBuy({ ...base, ethIn: 0n, expectedTokensOut: 1n })).toThrow(PlanError);
  });

  it('refuses a slippage limit that is no limit', () => {
    expect(() => planLaunchBuy({ ...base, ethIn: 1n, expectedTokensOut: 100n, slippageBps: 9_000 })).toThrow(PlanError);
  });

  it('refuses a floor that rounds to nothing', () => {
    expect(() => planLaunchBuy({ ...base, ethIn: 1n, expectedTokensOut: 1n, slippageBps: 5_000 })).toThrow(PlanError);
  });
});

describe('planLaunchSell', () => {
  const base = {
    network,
    market: market(ROUTED[0]!),
    token: { address: TOKEN, symbol: 'TEST', decimals: 18 },
    account: ACCOUNT,
    krwPerEth: KRW_PER_ETH,
    nonce: 0n,
    deadline: DEADLINE,
    feeBps: 0,
    feeWei: 0n,
  };

  it('spends nothing against the limit and needs no second factor', () => {
    const plan = planLaunchSell({ ...base, amount: 1_000n, expectedEthOut: 10_000n, stepUpKrw: 1n });
    expect(plan.action).toBe('launch_sell');
    expect(plan.maxOutflowKrw).toBe(0n);
    expect(plan.requires2fa).toBe(false);
    expect(plan.launch).toMatchObject({ side: 'sell', minOut: 9_700n, tokenAmount: 1_000n });
  });
});

describe('batchMatchesTrade', () => {
  const DIRECT: readonly LaunchVenue[] = [
    { kind: 'notus', launchpad: network.notus.launchpad },
    { kind: 'gm-curve', pump: network.giwamarkets.pump },
    { kind: 'gdf-curve', launchpad: network.giwadotfun.launchpad },
  ];
  const base = {
    network,
    token: { address: TOKEN, symbol: 'TEST', decimals: 18 },
    account: ACCOUNT,
    krwPerEth: KRW_PER_ETH,
    nonce: 3n,
    deadline: DEADLINE,
    feeBps: 100,
  };
  const buy = (venue: LaunchVenue) =>
    planLaunchBuy({ ...base, market: market(venue), ethIn: parseEther('0.01'), expectedTokensOut: 10_000n });
  const sale = (venue: LaunchVenue) =>
    planLaunchSell({ ...base, market: market(venue), amount: 1_000n, expectedEthOut: 10_000n, feeWei: 100n });

  it.each([...ROUTED, ...DIRECT].map((venue) => [venue.kind, venue] as const))('accepts what the SDK builds for %s', (_, venue) => {
    const bought = buy(venue);
    expect(batchMatchesTrade(bought.steps, bought.launch!)).toBe(true);
    const sold = sale(venue);
    expect(batchMatchesTrade(sold.steps, sold.launch!)).toBe(true);
  });

  it('reads the wire form, where amounts are strings', () => {
    const plan = sale(ROUTED[0]!);
    const steps = plan.steps.map((step) => ({ ...step, value: step.value.toString() }));
    const launch = plan.launch!;
    const wire = {
      ...launch,
      ethAmount: launch.ethAmount.toString(),
      feeWei: launch.feeWei.toString(),
      tokenAmount: launch.tokenAmount.toString(),
      minOut: launch.minOut.toString(),
    };
    expect(batchMatchesTrade(steps, wire)).toBe(true);
  });

  it('reads the floor from the calldata', () => {
    const plan = sale(ROUTED[0]!);
    expect(readLaunchBatch(plan.steps)).toMatchObject({ side: 'sell', token: TOKEN, tokensIn: 1_000n, minOut: 9_700n });
  });

  it.each([
    ['a higher floor than the batch signs', { minOut: 9_701n }],
    ['another token', { token: ACCOUNT }],
    ['another amount', { tokenAmount: 999n }],
    ['another side', { side: 'buy' as const }],
  ])('refuses a sale claiming %s', (_, claim) => {
    const plan = sale(ROUTED[0]!);
    expect(batchMatchesTrade(plan.steps, { ...plan.launch!, ...claim })).toBe(false);
  });

  it('refuses a buy claiming to spend less than it sends', () => {
    const plan = buy(ROUTED[0]!);
    expect(batchMatchesTrade(plan.steps, { ...plan.launch!, ethAmount: parseEther('0.001') })).toBe(false);
  });

  it('refuses a fee beside a direct trade that differs from the one shown', () => {
    const plan = buy(DIRECT[0]!);
    expect(batchMatchesTrade(plan.steps, { ...plan.launch!, feeWei: 1n })).toBe(false);
  });

  it('refuses an approval larger than the sale', () => {
    const plan = sale(ROUTED[0]!);
    const widened = sellSteps({
      network,
      market: market(ROUTED[0]!),
      symbol: 'TEST',
      decimals: 18,
      amount: 2_000n,
      minEthOut: 9_700n,
      feeBps: 100,
      feeWei: 0n,
      deadline: DEADLINE,
    });
    expect(batchMatchesTrade([widened[0]!, plan.steps[1]!], plan.launch!)).toBe(false);
  });

  it('refuses a batch that does anything else as well', () => {
    const plan = sale(ROUTED[0]!);
    const extra = { to: TOKEN, value: 0n, data: '0xdeadbeef' as Hex };
    expect(readLaunchBatch([...plan.steps, extra])).toBeNull();
    expect(readLaunchBatch([...plan.steps, plan.steps[1]!])).toBeNull();
    expect(readLaunchBatch([])).toBeNull();
  });
});

describe('explainRevert', () => {
  const routerError = (errorName: string, args: readonly unknown[]) =>
    encodeErrorResult({ abi: leviosaLaunchRouterAbi, errorName, args } as never);
  const reason = (text: string): Hex =>
    `0x08c379a0${encodeAbiParameters([{ type: 'string' }], [text]).slice(2)}`;

  it('names the router\'s own errors', () => {
    expect(explainRevert(routerError('InsufficientTokensOut', [1n, 2n])).code).toBe('SLIPPAGE');
    expect(explainRevert(routerError('FeeAboveAgreed', [200, 100])).code).toBe('FEE_CHANGED');
    expect(explainRevert(routerError('Expired', [1n])).code).toBe('EXPIRED');
  });

  it('unwraps a venue failure to what the launchpad said', () => {
    const wrapped = routerError('VenueCallFailed', [reason('JoseonCurve: SLIPPAGE')]);
    expect(explainRevert(wrapped).code).toBe('SLIPPAGE');
  });

  it('reads a Gamapad curve refusing an order bigger than it can fill', () => {
    expect(explainRevert(routerError('VenueCallFailed', [reason('buy quote')])).code).toBe('NOT_TRADABLE');
    expect(explainRevert(routerError('VenueCallFailed', [reason('deadline/phase')])).code).toBe('NOT_TRADABLE');
  });

  it('reads Gama.win refusing a buy over its limit, and a closed curve', () => {
    const venue = (errorName: string) =>
      routerError('VenueCallFailed', [encodeErrorResult({ abi: venueErrorsAbi, errorName } as never)]);
    expect(explainRevert(venue('BuyLimitExceeded')).code).toBe('LAUNCH_RESTRICTED');
    expect(explainRevert(venue('TradingClosed')).code).toBe('NOT_TRADABLE');
    expect(explainRevert(venue('MinimumNotMet')).code).toBe('SLIPPAGE');
  });

  it('reads a Custos sale worth more than the launch raised as one to make smaller', () => {
    const error = explainRevert(routerError('VenueCallFailed', [reason('SLIPPAGE_OR_RESERVE')]));
    expect(error.code).toBe('NOT_TRADABLE');
    expect(error.message).toContain('smaller');
  });

  it('reads Vorda paused, and a graduating buy short of gas', () => {
    const venue = (errorName: string) =>
      routerError('VenueCallFailed', [encodeErrorResult({ abi: venueErrorsAbi, errorName } as never)]);
    expect(explainRevert(venue('EnforcedPause'))).toMatchObject({ code: 'NOT_TRADABLE', message: 'This market is paused.' });
    expect(explainRevert(venue('AlreadyGraduated')).code).toBe('NOT_TRADABLE');
    expect(explainRevert(venue('InsufficientGasForMigration')).message).toContain('gas');
    // Vorda's dust trade shares the router's own error.
    expect(explainRevert(routerError('VenueCallFailed', [routerError('ZeroAmount', [])])).message).toContain('too small');
  });

  it('reads Soom through the pool manager\'s wrapping, down to the rule that refused', () => {
    const venueError = (errorName: string, args: readonly unknown[] = []) =>
      encodeErrorResult({ abi: venueErrorsAbi, errorName, args } as never);
    const hook = network.soom.hook;
    const module = getAddress('0x0f52da970834c4775d11a4Cde724c9d3943B18DD');
    const fromHook = (reason: Hex) =>
      routerError('VenueCallFailed', [venueError('WrappedError', [hook, '0x575e24b4', reason, '0xa9e35b2f'])]);

    const verified = explainRevert(fromHook(venueError('ModuleRefused', [module, venueError('NotVerified', [ROUTER])])));
    expect(verified.code).toBe('LAUNCH_RESTRICTED');
    expect(verified.message).toContain('verified');
    const capped = explainRevert(fromHook(venueError('ModuleRefused', [module, venueError('CapExceeded', [ROUTER, 5n])])));
    expect(capped.message).toContain('wallet cap');
    // The hook keeps only the first bytes of a module's reason; one it cannot read is still a refusal.
    expect(explainRevert(fromHook(venueError('ModuleRefused', [module, '0x1234'])))).toMatchObject({ code: 'LAUNCH_RESTRICTED' });
    expect(explainRevert(fromHook(venueError('PartialFill'))).code).toBe('NOT_TRADABLE');

    expect(explainRevert(routerError('VenueCallFailed', [venueError('Slippage', [1n, 2n])])).code).toBe('SLIPPAGE');
    expect(explainRevert(routerError('VenueCallFailed', [venueError('UnknownLaunch')])).code).toBe('NOT_TRADABLE');
  });

  it('keeps an unknown reason readable instead of hiding it', () => {
    const error = explainRevert(routerError('VenueCallFailed', [reason('something odd')]));
    expect(error).toBeInstanceOf(LaunchTradeError);
    expect(error.code).toBe('REVERTED');
    expect(error.message).toContain('something odd');
  });

  it('survives bytes it cannot read', () => {
    expect(explainRevert('0xdeadbeef').code).toBe('REVERTED');
  });
});

describe('decodeV4Slot0', () => {
  it('unpacks the price and the protocol fee', () => {
    const word = (7n << 184n) | (123n << 160n) | 456n;
    expect(decodeV4Slot0(`0x${word.toString(16).padStart(64, '0')}`)).toEqual({ sqrtPriceX96: 456n, protocolFee: 7 });
  });
});

describe('v4EthDepth', () => {
  it('reads the ETH side of a full-range pool off its liquidity and price', () => {
    // Off a graduated Gamapad pool on GIWA Sepolia: L and the price at tick 204373.
    const liquidity = 31_195_887_405_288_861_370_625n;
    const sqrtPriceX96 = (liquidity << 96n) / parseEther('1.138681659211015731');
    const depth = v4EthDepth(liquidity, sqrtPriceX96)!;
    expect(depth - parseEther('1.138681659211015731')).toBeLessThan(10n ** 6n);
    expect(depth).toBeGreaterThanOrEqual(parseEther('1.138681659211015731'));
  });

  it('ignores what shares the word with the liquidity, and a pool with no price', () => {
    expect(v4EthDepth((9n << 128n) | 5n, 1n << 96n)).toBe(5n);
    expect(v4EthDepth(5n, 0n)).toBeNull();
  });
});

describe('readMarket', () => {
  /** A client answering `readContract` by function name, and by contract when it matters. */
  const clientFor = (reads: Record<string, unknown>) =>
    ({
      readContract: ({ address, functionName }: { address: Address; functionName: string }) => {
        const answer = reads[`${address}.${functionName}`] ?? reads[functionName];
        if (answer === undefined) return Promise.reject(new Error(`reverted: ${functionName}`));
        return Promise.resolve(answer);
      },
    }) as unknown as PublicClient;

  const ETHER = parseEther('1');

  describe('Gamapad', () => {
    it('reads a graduated token\'s ETH depth from the v4 pool, which holds no balance of its own', async () => {
      const g = network.gamapad;
      const key = { currency0: zeroAddress, currency1: TOKEN, fee: 0, tickSpacing: 60, hooks: g.hook };
      const slot0Key = v4Slot0Key(key);
      const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;
      // One token costs a quarter of an ETH: sqrtPrice is 2, in Q96.
      const slots: Record<string, string> = { [slot0Key]: word(2n << 96n), [v4LiquidityKey(slot0Key)]: word(8n * ETHER) };
      const reads: Record<string, unknown> = { curveOf: ACCOUNT, phase: 2, reserveEth: 0n, graduationEth: ETHER, creatorTaxBps: 100, baseFeeBps: 100, poolKey: key };
      const client = {
        readContract: ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) =>
          Promise.resolve(functionName === 'extsload' ? slots[String(args?.[0])] : reads[functionName]),
      } as unknown as PublicClient;

      const read = await readMarket(client, network, 'gamapad', TOKEN);
      expect(read).toMatchObject({ phase: 'pool', priceWei: ETHER / 4n, liquidityWei: 4n * ETHER, buyable: true, sellable: true });
    });
  });

  describe('Floor1', () => {
    /** The live layout of `curve(token)`, read off a token at block 40,177,000. */
    const curve = (realQuote: bigint, realToken: bigint, status: number, creator: Address = ACCOUNT) =>
      [creator, network.weth, zeroAddress, 10n * ETHER, 1_000_000n * ETHER, realQuote, realToken, 5n * ETHER, 0n, 0n, 3000, 60, 100, 5000, 0, status] as const;
    const fee = 500_000_000_000n; // 0.5% of the 0.0001 ETH probe.

    it('prices a token from the curve\'s reserves', async () => {
      const client = clientFor({ curve: curve(ETHER, 500_000n * ETHER, 1), quoteBuy: [19n * ETHER, fee, 0n] });
      const read = await readMarket(client, network, 'floor1', TOKEN);
      expect(read).toMatchObject({ phase: 'curve', progress: 0.2, liquidityWei: ETHER, venueFeeBps: 50, buyable: true, sellable: true });
      expect(read.priceWei).toBe((11n * ETHER * ETHER) / (1_500_000n * ETHER));
      expect(marketCapWei(read.priceWei, { decimals: 18, totalSupply: 1_000_000n * ETHER })).toBeGreaterThan(0n);
    });

    it('closes a market past its target, where trading stops both ways', async () => {
      const client = clientFor({ curve: curve(6n * ETHER, 250_000n * ETHER, 2) });
      const read = await readMarket(client, network, 'floor1', TOKEN);
      expect(read).toMatchObject({ phase: 'closed', progress: 1, venueFeeBps: null, buyable: false, sellable: false });
      expect(read.priceWei).not.toBeNull();
    });

    it('refuses a token the market never saw', async () => {
      const client = clientFor({ curve: curve(0n, 0n, 0, zeroAddress) });
      await expect(readMarket(client, network, 'floor1', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    });

    it('finds its own tokens from the chain', async () => {
      const client = clientFor({ curve: curve(0n, ETHER, 1) });
      await expect(detectLaunchpad(client, network, TOKEN)).resolves.toBe('floor1');
    });
  });

  describe('GamaLaunchpad', () => {
    const [first, second] = network.gamalaunchpad.launchpads as [Address, Address];
    const none = [zeroAddress, 0n, 0n, 0n, 0n, false] as const;
    const onCurve = [ACCOUNT, 2n * ETHER, 1_000n * ETHER, ETHER, 400n * ETHER, false] as const;
    const graduated = [ACCOUNT, 2n * ETHER, 1_000n * ETHER, 0n, 0n, true] as const;

    it('reads a curve from whichever launchpad launched the token', async () => {
      const client = clientFor({
        curves: none,
        [`${second}.curves`]: onCurve,
        curveSupply: 800n * ETHER,
        tradeFeeBps: 100n,
      });
      const read = await readMarket(client, network, 'gamalaunchpad', TOKEN);
      expect(read).toMatchObject({
        phase: 'curve',
        progress: 0.5,
        priceWei: (2n * ETHER * ETHER) / (1_000n * ETHER),
        liquidityWei: ETHER,
        venueFeeBps: 100,
        venue: { kind: 'gamalaunchpad', launchpad: second },
      });
    });

    it('moves a graduated token to the V2 pair, with its tax in the fee', async () => {
      const client = clientFor({
        [`${first}.curves`]: graduated,
        curves: none,
        pair: PAIR,
        [`${network.weth}.balanceOf`]: ETHER,
        [`${TOKEN}.balanceOf`]: 100n * ETHER,
        dexTaxBps: 100n,
      });
      expect(await readMarket(client, network, 'gamalaunchpad', TOKEN)).toMatchObject({
        phase: 'pool',
        progress: 1,
        priceWei: ETHER / 100n,
        liquidityWei: ETHER,
        venueFeeBps: 130,
        venue: { kind: 'v2-router-fot', router: network.gamalaunchpad.dexRouter, weth: network.weth },
      });
    });

    it('reads a first-launchpad token, which has no tax view, as untaxed', async () => {
      const client = clientFor({
        [`${first}.curves`]: graduated,
        curves: none,
        pair: PAIR,
        [`${network.weth}.balanceOf`]: ETHER,
        [`${TOKEN}.balanceOf`]: 100n * ETHER,
      });
      expect(await readMarket(client, network, 'gamalaunchpad', TOKEN)).toMatchObject({ venueFeeBps: 30 });
    });

    describe('on a launchpad that trades its own graduated tokens', () => {
      const pool = network.gamalaunchpad.poolLaunchpads[0]!;

      it('keeps a graduated token on its launchpad, with the launchpad and creator fees on top of the pair', async () => {
        const client = clientFor({
          curves: none,
          [`${pool}.curves`]: graduated,
          pair: PAIR,
          [`${network.weth}.balanceOf`]: ETHER,
          [`${TOKEN}.balanceOf`]: 100n * ETHER,
          tradeFeeBps: 100n,
          creatorFees: [ACCOUNT, 1_000n],
        });
        expect(await readMarket(client, network, 'gamalaunchpad', TOKEN)).toMatchObject({
          phase: 'pool',
          priceWei: ETHER / 100n,
          liquidityWei: ETHER,
          venueFeeBps: 1_130,
          venue: { kind: 'gamalaunchpad', launchpad: pool },
        });
      });

      it('adds the creator fee to a curve trade', async () => {
        const client = clientFor({
          curves: none,
          [`${pool}.curves`]: onCurve,
          curveSupply: 800n * ETHER,
          tradeFeeBps: 100n,
          creatorFees: [ACCOUNT, 100n],
        });
        expect(await readMarket(client, network, 'gamalaunchpad', TOKEN)).toMatchObject({ venueFeeBps: 200, venue: { kind: 'gamalaunchpad', launchpad: pool } });
      });
    });

    it('refuses a token neither launched', async () => {
      await expect(readMarket(clientFor({ curves: none }), network, 'gamalaunchpad', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    });
  });

  describe('Naruswap', () => {
    const reads = (isIssued: boolean, wethInPair: bigint) => ({
      isIssued,
      getPair: PAIR,
      [`${network.weth}.balanceOf`]: wethInPair,
      [`${TOKEN}.balanceOf`]: 100n * ETHER,
    });

    it('reads the pair of an issued token', async () => {
      const read = await readMarket(clientFor(reads(true, ETHER)), network, 'naruswap', TOKEN);
      expect(read).toMatchObject({
        phase: 'pool',
        progress: null,
        priceWei: ETHER / 100n,
        venueFeeBps: 30,
        buyable: true,
        venue: { kind: 'v2-router', router: network.naruswap.dexRouter, weth: network.weth },
      });
    });

    it('closes a pool its issuer has drained, rather than price dust', async () => {
      const read = await readMarket(clientFor(reads(true, 1n)), network, 'naruswap', TOKEN);
      expect(read).toMatchObject({ phase: 'closed', priceWei: null, buyable: false, sellable: false });
    });

    it('refuses a token its factory did not issue, whatever pools it has', async () => {
      await expect(readMarket(clientFor(reads(false, ETHER)), network, 'naruswap', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    });
  });

  describe('Ammora', () => {
    const curve = (status: number) => ({
      curveForToken: CURVE,
      status,
      quoteToken: network.weth,
      quoteReserve: ETHER / 10n,
      migrationQuoteThreshold: ETHER / 4n,
      currentFeeBps: 95n,
    });

    it('reads a trading curve, priced by a small quote, traded through the adapter', async () => {
      const quote = [{ amountIn: 10n ** 14n, amountOut: ETHER, amountLeft: 0n, nextSqrtPrice: 1n }, 1n] as const;
      const read = await readMarket(clientFor({ ...curve(1), quoteExactInput: quote }), network, 'ammora', TOKEN);
      expect(read).toMatchObject({
        phase: 'curve',
        progress: 0.4,
        priceWei: 10n ** 14n,
        liquidityWei: ETHER / 10n,
        venueFeeBps: 95,
        buyable: true,
        venue: { kind: 'ammora-curve', adapter: network.ammora.adapter, curve: CURVE },
      });
    });

    it('moves a migrated token to its pool, probed no deeper than the pool is', async () => {
      const reads = { ...curve(3), canonicalPool: PAIR, [`${network.weth}.balanceOf`]: 10n ** 12n, quoteExactIn: 10n ** 10n, [`${PAIR}.currentFeeBps`]: 100n };
      const read = await readMarket(clientFor(reads), network, 'ammora', TOKEN);
      expect(read).toMatchObject({
        phase: 'pool',
        priceWei: ETHER,
        liquidityWei: 10n ** 12n,
        venueFeeBps: 100,
        buyable: true,
        venue: { kind: 'ammora-pool', router: network.ammora.dexRouter, pool: PAIR },
      });
    });

    it('closes a migrated pool that will not quote a tiny buy', async () => {
      const reads = { ...curve(3), canonicalPool: PAIR, [`${network.weth}.balanceOf`]: 10n ** 12n };
      const read = await readMarket(clientFor(reads), network, 'ammora', TOKEN);
      expect(read).toMatchObject({ phase: 'closed', priceWei: null, buyable: false, sellable: false });
    });

    it('refuses a token the factory never launched', async () => {
      await expect(readMarket(clientFor({ curveForToken: zeroAddress }), network, 'ammora', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    });

    it('reads tAMM in the pool Ammora opened, through the main router, priced by its six decimals', async () => {
      const [{ token, pool }] = network.ammora.mainPools as [{ token: Address; pool: Address }];
      const reads = { [`${network.weth}.balanceOf`]: 200n * ETHER, decimals: 6, currentFeeBps: 100n, quoteExactIn: 4_000_000n };
      const read = await readMarket(clientFor(reads), network, 'ammora', token);
      expect(read).toMatchObject({
        phase: 'pool',
        progress: null,
        // A probe of 10^14 wei buys 4 whole tAMM: 2.5 * 10^13 wei each.
        priceWei: 25n * 10n ** 12n,
        liquidityWei: 200n * ETHER,
        venueFeeBps: 100,
        buyable: true,
        venue: { kind: 'ammora-pool', router: network.ammora.mainRouter, pool },
      });
    });

    it('finds tAMM on Ammora without asking the launch factory', async () => {
      const [{ token }] = network.ammora.mainPools as [{ token: Address }];
      const silent = { readContract: () => Promise.reject(new Error('reverted')) } as unknown as PublicClient;
      await expect(detectLaunchpad(silent, network, token)).resolves.toBe('ammora');
      await expect(detectLaunchpad(silent, network, TOKEN)).resolves.toBeNull();
    });
  });

  describe('Giwater', () => {
    const keys = giwaterPoolKeys(network, TOKEN);
    // Pools by index into `keys`: [sqrtPrice in Q96, liquidity]. Every other pool is uninitialised.
    const giwater = (pools: Record<number, readonly [bigint, bigint]>, decimals = 18) => {
      const byId = new Map(Object.entries(pools).map(([index, pool]) => [infinityPoolId(keys[Number(index)]!), pool]));
      return {
        readContract: ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
          const [sqrtPrice, liquidity] = byId.get(args?.[0] as Hex) ?? [0n, 0n];
          if (functionName === 'getSlot0') return Promise.resolve([sqrtPrice << 96n, 0, 0, 0]);
          if (functionName === 'getLiquidity') return Promise.resolve(liquidity);
          return Promise.resolve(decimals);
        },
      } as unknown as PublicClient;
    };

    it('reads a native pool: four base units a wei, and depth from the liquidity in range', async () => {
      const read = await readMarket(giwater({ 0: [2n, 8n * ETHER] }), network, 'giwater', TOKEN);
      expect(read).toMatchObject({
        phase: 'pool',
        progress: null,
        priceWei: ETHER / 4n,
        liquidityWei: 4n * ETHER,
        venueFeeBps: 0.67,
        buyable: true,
        venue: { kind: 'giwater', adapter: network.giwater.adapter, key: { currency0: zeroAddress, currency1: TOKEN, fee: 67 } },
      });
    });

    it('reads a wrapped pool the other way up, where the token sorts first', async () => {
      const read = await readMarket(giwater({ 4: [2n, 8n * ETHER] }), network, 'giwater', TOKEN);
      expect(read).toMatchObject({
        priceWei: 4n * ETHER,
        liquidityWei: 16n * ETHER,
        venueFeeBps: 3.35,
        venue: { kind: 'giwater', key: { currency0: TOKEN, currency1: network.weth, fee: 335 } },
      });
    });

    it('trades the deepest of a token\'s pools', async () => {
      const read = await readMarket(giwater({ 0: [2n, 8n * ETHER], 2: [2n, 80n * ETHER] }), network, 'giwater', TOKEN);
      expect(read.venue).toMatchObject({ kind: 'giwater', key: { currency0: zeroAddress, fee: 2011 } });
      expect(read.liquidityWei).toBe(40n * ETHER);
    });

    it('prices a whole token by its own decimals', async () => {
      const read = await readMarket(giwater({ 0: [2n, 8n * ETHER] }, 6), network, 'giwater', TOKEN);
      expect(read.priceWei).toBe(250_000n);
    });

    it('looks at native and wrapped pools on the three tiers, and nothing with a hook', () => {
      expect(keys.map((key) => key.fee)).toEqual([67, 335, 2011, 67, 335, 2011]);
      expect(keys.filter((key) => key.currency0 === zeroAddress)).toHaveLength(3);
      expect(keys.every((key) => key.hooks === zeroAddress)).toBe(true);
      expect(BigInt(keys[2]!.parameters)).toBe(60n << 16n);
    });

    it('refuses a token with no pool that holds liquidity', async () => {
      await expect(readMarket(giwater({}), network, 'giwater', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    });
  });
});

describe('readMarket on Gama.win', () => {
  const ETHER = parseEther('1');
  const key = { currency0: zeroAddress, currency1: TOKEN, fee: 10_000, tickSpacing: 200, hooks: zeroAddress };
  const config = {
    curveFeeBps: 100,
    poolFeeBps: 100,
    creatorTaxBps: 200,
    holderFeeBps: 0,
    maxBuyBps: 200,
    terms: { supply: 10n ** 27n, sale: 78n * 10n ** 25n, target: (78n * ETHER) / 10n },
  };
  // One token costs a quarter of an ETH: sqrtPrice is 2, in Q96, and ETH is currency0.
  const gama = (phase: number, quote: Address = zeroAddress) =>
    ({
      readContract: ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
        if (functionName === 'launch') return Promise.resolve({ curve: CURVE, quote, creator: ACCOUNT, phase, key });
        if (args?.[0] !== v4PoolId(key)) return Promise.reject(new Error('unknown pool'));
        if (functionName === 'launchState') return Promise.resolve([config, { principal: (39n * ETHER) / 10n }, 0n]);
        if (functionName === 'poolState') return Promise.resolve([2n << 96n, 0, 10_000, 8n * ETHER]);
        return Promise.reject(new Error(`reverted: ${functionName}`));
      },
    }) as unknown as PublicClient;

  it('reads a curve: half way to its target, its fee with the creator tax, and its cap on one buy', async () => {
    const read = await readMarket(gama(1), network, 'gamawin', TOKEN);
    expect(read).toMatchObject({
      phase: 'curve',
      progress: 0.5,
      priceWei: ETHER / 4n,
      liquidityWei: (39n * ETHER) / 10n,
      venueFeeBps: 300,
      buyable: true,
      sellable: true,
      venue: { kind: 'gamawin', router: network.gamawin.tradeRouter },
    });
    expect(read.notes.join(' ')).toContain('2% of the supply');
  });

  it('reads a graduated pool, whose LP fee, pool fee and creator tax all apply', async () => {
    const read = await readMarket(gama(5), network, 'gamawin', TOKEN);
    expect(read).toMatchObject({ phase: 'pool', progress: 1, priceWei: ETHER / 4n, liquidityWei: 4n * ETHER, venueFeeBps: 400, buyable: true });
  });

  it('does not trade a token between its curve and its pool', async () => {
    const read = await readMarket(gama(3), network, 'gamawin', TOKEN);
    expect(read).toMatchObject({ phase: 'graduating', buyable: false, sellable: false });
  });

  it('does not trade a token priced in something other than ETH', async () => {
    const read = await readMarket(gama(1, PAIR), network, 'gamawin', TOKEN);
    expect(read).toMatchObject({ phase: 'curve', priceWei: null, liquidityWei: null, buyable: false, sellable: false });
    expect(read.notes.join(' ')).toContain('other than ETH');
  });

  it('refuses a token the factory never launched, and only that', async () => {
    const unknown = {
      readContract: () =>
        Promise.reject(new ContractFunctionRevertedError({ abi: gamaWinFactoryAbi, data: '0xf6806bf8', functionName: 'launch' })),
    } as unknown as PublicClient;
    await expect(readMarket(unknown, network, 'gamawin', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);

    const down = { readContract: () => Promise.reject(new Error('node down')) } as unknown as PublicClient;
    await expect(readMarket(down, network, 'gamawin', TOKEN)).rejects.toThrow('node down');
  });
});

describe('readMarket on Custos', () => {
  const ETHER = parseEther('1');
  const launchpad = network.custos.launchpad;
  const tokenOf = (id: number) => getContractAddress({ from: launchpad, nonce: BigInt(id) });
  const custos = (count: number, launch: Record<string, unknown>) =>
    ({
      readContract: ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
        if (functionName === 'launchCount') return Promise.resolve(BigInt(count));
        if (functionName === 'getLaunch') return Promise.resolve({ token: tokenOf(Number(args?.[0])), ...launch });
        return Promise.reject(new Error(`reverted: ${functionName}`));
      },
    }) as unknown as PublicClient;

  it('finds a token’s launch id from the launchpad’s own nonces, and prices its curve', async () => {
    const token = tokenOf(19);
    const read = await readMarket(custos(40, { tokenReserve: 4n * ETHER, quoteReserve: ETHER, raised: ETHER / 2n }), network, 'custos', token);
    expect(read).toMatchObject({
      phase: 'curve',
      progress: null,
      priceWei: ETHER / 4n,
      liquidityWei: ETHER / 2n,
      venueFeeBps: 0,
      buyable: true,
      sellable: true,
      venue: { kind: 'custos', launchpad, id: 19 },
    });
  });

  it('cannot sell where nothing was raised', async () => {
    const read = await readMarket(custos(40, { tokenReserve: ETHER, quoteReserve: ETHER, raised: 0n }), network, 'custos', tokenOf(3));
    expect(read).toMatchObject({ buyable: true, sellable: false });
  });

  it('refuses a token the launchpad never created, and finds one launched since', async () => {
    await expect(readMarket(custos(40, {}), network, 'custos', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    const fresh = tokenOf(45);
    await expect(readMarket(custos(40, {}), network, 'custos', fresh)).rejects.toBeInstanceOf(NotOnLaunchpadError);
    const read = await readMarket(custos(45, { tokenReserve: ETHER, quoteReserve: ETHER, raised: 1n }), network, 'custos', fresh);
    expect(read.venue).toMatchObject({ kind: 'custos', id: 45 });
  });

  it('detects a Custos token from the launch count alone', async () => {
    const count = {
      readContract: ({ address, functionName }: { address: Address; functionName: string }) =>
        address === launchpad && functionName === 'launchCount' ? Promise.resolve(50n) : Promise.reject(new Error('reverted')),
    } as unknown as PublicClient;
    await expect(detectLaunchpad(count, network, tokenOf(7))).resolves.toBe('custos');
  });
});

describe('readMarket on Vorda', () => {
  const ETHER = parseEther('1');
  const MILLION = 10n ** 24n;
  const launchpad = network.vorda.launchpad;
  // Started at 1 ETH and 1,200M tokens virtual; 400M of the 800M on sale are sold.
  const halfway = { creator: ACCOUNT, creatorFeeBps: 100, graduated: false, migrated: false, virtualEth: 2n * ETHER, virtualToken: 800n * MILLION, realEth: ETHER, tokensSold: 400n * MILLION };
  const vorda = (curve: Record<string, unknown>, pool: { weth: bigint; tokens: bigint } = { weth: 0n, tokens: 0n }) =>
    ({
      readContract: ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
        if (address === launchpad && functionName === 'getCurve') return Promise.resolve(curve);
        if (address === launchpad && functionName === 'platformFeeBps') return Promise.resolve(100n);
        if (address === network.vorda.dexFactory && functionName === 'getPair') return Promise.resolve(PAIR);
        if (functionName === 'balanceOf' && args?.[0] === PAIR) return Promise.resolve(address === network.weth ? pool.weth : pool.tokens);
        return Promise.reject(new Error(`reverted: ${functionName}`));
      },
    }) as unknown as PublicClient;

  it('reads a curve: half its supply sold, Vorda\'s fee with the creator\'s, and the ETH it graduates at', async () => {
    const read = await readMarket(vorda(halfway), network, 'vorda', TOKEN);
    expect(read).toMatchObject({
      phase: 'curve',
      progress: 0.5,
      priceWei: (2n * ETHER) / 800_000_000n,
      liquidityWei: ETHER,
      venueFeeBps: 200,
      buyable: true,
      sellable: true,
      venue: { kind: 'vorda', launchpad },
    });
    expect(read.notes.join(' ')).toContain('at about 2 ETH');
  });

  it('cannot sell a curve nobody has bought from', async () => {
    const fresh = { ...halfway, virtualEth: ETHER, virtualToken: 1_200n * MILLION, realEth: 0n, tokensSold: 0n };
    const read = await readMarket(vorda(fresh), network, 'vorda', TOKEN);
    expect(read).toMatchObject({ progress: 0, buyable: true, sellable: false });
  });

  it('sends a graduated token to its pool on Vorda\'s V2 router', async () => {
    const graduated = { ...halfway, graduated: true, migrated: true, realEth: 0n, tokensSold: 800n * MILLION };
    const read = await readMarket(vorda(graduated, { weth: 2n * ETHER, tokens: 8n * ETHER }), network, 'vorda', TOKEN);
    expect(read).toMatchObject({
      phase: 'pool',
      progress: 1,
      priceWei: ETHER / 4n,
      liquidityWei: 2n * ETHER,
      venueFeeBps: 30,
      buyable: true,
      sellable: true,
      venue: { kind: 'v2-router', router: network.vorda.dexRouter, weth: network.weth },
    });
  });

  it('does not trade a full curve whose move to a pool failed', async () => {
    const stuck = { ...halfway, graduated: true, tokensSold: 800n * MILLION };
    const read = await readMarket(vorda(stuck), network, 'vorda', TOKEN);
    expect(read).toMatchObject({ phase: 'graduating', progress: 1, buyable: false, sellable: false, venue: { kind: 'vorda' } });
  });

  it('refuses a token the launchpad never created', async () => {
    await expect(readMarket(vorda({ ...halfway, creator: zeroAddress }), network, 'vorda', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
  });

  it('detects a Vorda token from its curve alone', async () => {
    const only = {
      readContract: ({ address, functionName }: { address: Address; functionName: string }) =>
        address === launchpad && functionName === 'getCurve' ? Promise.resolve(halfway) : Promise.reject(new Error('reverted')),
    } as unknown as PublicClient;
    await expect(detectLaunchpad(only, network, TOKEN)).resolves.toBe('vorda');
  });
});

describe('v4EthBelow', () => {
  it('reads the ETH a position holds between the price and its top edge', () => {
    // Half way down in square-root terms: L·(2 − 1)/(2·1) = L/2.
    expect(v4EthBelow(8n * 10n ** 18n, 1n << 96n, 2n << 96n)).toBe(4n * 10n ** 18n);
    // Off a Soom pool on GIWA Sepolia: no buy yet, so no ETH.
    expect(v4EthBelow(3_168_136_834_594_109_545_396n, 25_007_809_526_767_100_250_892_551_167_353_830n, 25_007_809_526_767_100_250_892_551_167_353_830n)).toBe(0n);
  });

  it('ignores what shares the word with the liquidity, and a pool with no price', () => {
    expect(v4EthBelow((9n << 128n) | 8n, 1n << 96n, 2n << 96n)).toBe(4n);
    expect(v4EthBelow(5n, 0n, 1n << 96n)).toBeNull();
  });
});

describe('readMarket on Soom', () => {
  const ETHER = parseEther('1');
  const s = network.soom;
  const POOL_ID = `0x${'77'.repeat(32)}` as Hex;
  const VERIFIED_ONLY = getAddress('0x0f52da970834c4775d11a4Cde724c9d3943B18DD');
  const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;
  const slot0Key = v4Slot0Key({ currency0: zeroAddress, currency1: TOKEN, fee: 0, tickSpacing: 60, hooks: s.hook });

  interface SoomState {
    createdAt?: number;
    buyExtra?: bigint;
    sellExtra?: bigint;
    snipe?: bigint;
    refusedBy?: Address;
    modules?: Address[];
    capOn?: boolean;
    room?: bigint;
  }

  /**
   * One token costs one ETH (sqrtPrice 1 in Q96), below an opening price four times
   * cheaper, so the position holds half its liquidity in ETH. A 200 bps fee, 30% to Soom.
   */
  const soom = (state: SoomState = {}) =>
    ({
      readContract: ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
        if (address === s.factory && functionName === 'launchOf') {
          return Promise.resolve({ creator: ACCOUNT, configId: 0, feeBps: 200, createdAt: state.createdAt ?? 1, poolId: POOL_ID });
        }
        if (address === s.hook && functionName === 'launches' && args?.[0] === POOL_ID) {
          const split = { creator: 3334, holders: 3333, burn: 3333 };
          return Promise.resolve([TOKEN, 60, true, 200, 3000, 100, 2, split, 9900, 10, 1, 2n << 96n]);
        }
        if (address === s.hook && functionName === 'tradeTerms') {
          expect(args?.[1]).toBe(ROUTER);
          return Promise.resolve(
            args?.[2]
              ? [200n, state.buyExtra ?? 0n, state.snipe ?? 0n, state.refusedBy ?? zeroAddress]
              : [200n, state.sellExtra ?? 0n, 0n, zeroAddress],
          );
        }
        if (address === s.hook && functionName === 'modulesOf') return Promise.resolve(state.modules ?? []);
        if (address === s.poolManager && functionName === 'extsload') {
          return Promise.resolve(args?.[0] === slot0Key ? word(1n << 96n) : word(8n * ETHER));
        }
        if (address === s.walletCap && functionName === 'capOn') return Promise.resolve(state.capOn ?? false);
        if (address === s.walletCap && functionName === 'roomOf') return Promise.resolve(state.room ?? 0n);
        return Promise.reject(new Error(`reverted: ${functionName}`));
      },
    }) as unknown as PublicClient;

  it('reads the pool: its price, the ETH buyers have put in, and the fee through the router', async () => {
    const read = await readMarket(soom(), network, 'soom', TOKEN);
    expect(read).toMatchObject({
      launchpad: 'soom',
      phase: 'pool',
      progress: null,
      priceWei: ETHER,
      liquidityWei: 4n * ETHER,
      venueFeeBps: 200,
      buyable: true,
      sellable: true,
      venue: { kind: 'soom', router: s.router },
    });
    expect(read.notes[0]).toContain('30% of it to Soom, 23.34% to the creator');
  });

  it('counts what modules add for the router, a sale\'s extra and the snipe tax', async () => {
    const read = await readMarket(soom({ buyExtra: 300n, sellExtra: 489n, snipe: 1237n }), network, 'soom', TOKEN);
    expect(read.venueFeeBps).toBe(500);
    const notes = read.notes.join(' ');
    expect(notes).toContain('add 300 bps');
    expect(notes).toContain('489 bps more');
    expect(notes).toContain('1237 bps snipe tax');
  });

  it('does not buy where a verified-only gate refuses the router', async () => {
    const read = await readMarket(soom({ refusedBy: VERIFIED_ONLY }), network, 'soom', TOKEN);
    expect(read).toMatchObject({ buyable: false, sellable: true });
    expect(read.notes.join(' ')).toContain('Dojang-verified');
  });

  it('reads a wallet cap as one shared by every wallet behind the router', async () => {
    const open = await readMarket(soom({ modules: [s.walletCap], capOn: true, room: 5n * ETHER }), network, 'soom', TOKEN);
    expect(open.buyable).toBe(true);
    expect(open.notes.join(' ')).toContain('5 more tokens in all');
    const spent = await readMarket(soom({ modules: [s.walletCap], capOn: true, room: 0n }), network, 'soom', TOKEN);
    expect(spent.buyable).toBe(false);
    const lifted = await readMarket(soom({ modules: [s.walletCap], capOn: false }), network, 'soom', TOKEN);
    expect(lifted.buyable).toBe(true);
    expect(lifted.notes.join(' ')).not.toContain('cap');
  });

  it('refuses a token the factory never launched', async () => {
    await expect(readMarket(soom({ createdAt: 0 }), network, 'soom', TOKEN)).rejects.toBeInstanceOf(NotOnLaunchpadError);
  });

  it('detects a Soom token from its launch record alone', async () => {
    const only = {
      readContract: ({ address, functionName }: { address: Address; functionName: string }) =>
        address === s.factory && functionName === 'launchOf'
          ? Promise.resolve({ createdAt: 1_795_000_000, poolId: POOL_ID })
          : Promise.reject(new Error('reverted')),
    } as unknown as PublicClient;
    await expect(detectLaunchpad(only, network, TOKEN)).resolves.toBe('soom');
  });
});

describe('marketCapWei', () => {
  it('scales by the token\'s decimals', () => {
    expect(marketCapWei(2n, { decimals: 0, totalSupply: 5n })).toBe(10n);
    expect(marketCapWei(parseEther('0.001'), { decimals: 18, totalSupply: parseEther('1000') })).toBe(parseEther('1'));
    expect(marketCapWei(null, { decimals: 18, totalSupply: 1n })).toBeNull();
  });
});

describe('discovery', () => {
  const log = (address: Address, topics: readonly Hex[], data: Hex): RawLog => ({
    address,
    topics,
    data,
    blockNumber: 42n,
    transactionHash: `0x${'ab'.repeat(32)}`,
    logIndex: 1,
  });

  const gamaLaunch = () => {
    const topics = encodeEventTopics({
      abi: gamaFactoryAbi,
      eventName: 'LaunchCreated',
      args: { token: TOKEN, curve: CURVE, creator: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'uint16' },
        { type: 'uint16' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [ACCOUNT, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, 0, 0, 1n, 5n],
    );
    return { topics, data };
  };

  it('asks for every launch contract, both Gasok ones included', () => {
    const { addresses, topics } = launchLogFilter(network);
    expect(addresses).toContain(network.gasok.launchpads[0]);
    expect(addresses).toContain(network.gasok.launchpads[1]);
    expect(addresses).toContain(network.giwatools.launchpad);
    expect(topics.length).toBeGreaterThanOrEqual(9);
  });

  it('leaves a skipped launchpad out of the walk, and keeps graduations in it', () => {
    const { addresses } = launchLogFilter(network, ['gasok']);
    expect(addresses).not.toContain(network.gasok.launchpads[0]);
    expect(addresses).toContain(network.giwadotfun.dexFactory);
    expect(addresses).toContain(network.giwamarkets.pump);
  });

  it('follows every JakduPump factory, the current one included', () => {
    const current = getAddress('0xEf441290a61D5587FD745462FFB673098A7d6f7C');
    expect(launchLogFilter(network).addresses).toContain(current);
    const topics = encodeEventTopics({
      abi: jakduFactoryAbi,
      eventName: 'LaunchCreated',
      args: { token: TOKEN, pool: CURVE, creator: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'uint256' },
        { type: 'string' },
        { type: 'uint256' },
        { type: 'uint24' },
        { type: 'int24' },
        { type: 'int24' },
        { type: 'uint160' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [ACCOUNT, 1n, 'ipfs://x', 1n, 10_000, 0, 0, 1n, 1n, 1n],
    );
    expect(decodeLaunchLog(network, log(current, topics, data))).toMatchObject({
      launchpad: 'jakdupump',
      token: TOKEN,
      pool: CURVE,
    });
  });

  it('takes a Joseon token\'s curve and pair from the registry', () => {
    const topics = encodeEventTopics({
      abi: joseonRegistryAbi,
      eventName: 'LaunchRegistered',
      args: { token: TOKEN, creator: ACCOUNT, bondingCurve: CURVE },
    }) as Hex[];
    const data = encodeAbiParameters([{ type: 'address' }], [PAIR]);
    expect(decodeLaunchLog(network, log(network.joseon.registry, topics, data))).toMatchObject({
      launchpad: 'joseon',
      token: TOKEN,
      curve: CURVE,
      pool: PAIR,
    });
  });

  it('finds where a Giwadotfun token graduated, whichever side WETH sorts to', () => {
    const data = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [PAIR, 1n]);
    const topicsFor = (token0: Address, token1: Address) =>
      encodeEventTopics({ abi: v2FactoryAbi, eventName: 'PairCreated', args: { token0, token1 } }) as Hex[];

    expect(decodePoolLog(network, log(network.giwadotfun.dexFactory, topicsFor(TOKEN, network.weth), data))).toEqual({
      token: TOKEN,
      pool: PAIR,
    });
    expect(decodePoolLog(network, log(network.giwadotfun.dexFactory, topicsFor(network.weth, TOKEN), data))).toEqual({
      token: TOKEN,
      pool: PAIR,
    });
    // The same event from a factory nobody listed.
    expect(decodePoolLog(network, log(ACCOUNT, topicsFor(TOKEN, network.weth), data))).toBeNull();
  });

  it('finds where a GIWA.MARKETS token graduated', () => {
    const topics = encodeEventTopics({
      abi: giwaPumpAbi,
      eventName: 'Graduated',
      args: { token: TOKEN, pair: PAIR },
    }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
      [1n, 1n, 1n],
    );
    expect(decodePoolLog(network, log(network.giwamarkets.pump, topics, data))).toEqual({ token: TOKEN, pool: PAIR });
  });

  it('follows both GamaLaunchpads, and takes a token\'s future pair from its launch', () => {
    const { addresses } = launchLogFilter(network);
    expect(addresses).toEqual(expect.arrayContaining([...network.gamalaunchpad.launchpads]));

    const topics = encodeEventTopics({
      abi: gamaLaunchpadAbi,
      eventName: 'TokenCreated',
      args: { token: TOKEN, creator: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [
        { type: 'string' },
        { type: 'string' },
        {
          type: 'tuple',
          components: Array(5).fill({ type: 'string' }),
        },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      ['Test', 'TEST', ['', '', '', '', ''], PAIR, 1n, 2n, 3n],
    );
    for (const launchpad of network.gamalaunchpad.launchpads) {
      expect(decodeLaunchLog(network, log(launchpad, topics, data))).toMatchObject({
        launchpad: 'gamalaunchpad',
        token: TOKEN,
        creator: ACCOUNT,
        curve: null,
        pool: PAIR,
      });
    }
  });

  it('takes a Naruswap token from its issue and its pair from its listing', () => {
    const issued = encodeEventTopics({
      abi: naruFactoryAbi,
      eventName: 'TokenIssued',
      args: { token: TOKEN, issuer: ACCOUNT },
    }) as Hex[];
    const issuedData = encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'string' }],
      ['향로', 'HYANGNO', 1n, `0x${'00'.repeat(32)}`, '{}'],
    );
    expect(decodeLaunchLog(network, log(network.naruswap.factory, issued, issuedData))).toMatchObject({
      launchpad: 'naruswap',
      token: TOKEN,
      creator: ACCOUNT,
    });

    const listed = encodeEventTopics({
      abi: naruFactoryAbi,
      eventName: 'TokenListed',
      args: { token: TOKEN, pair: PAIR },
    }) as Hex[];
    const listedData = encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'address' }],
      [1n, 1n, ACCOUNT],
    );
    expect(decodePoolLog(network, log(network.naruswap.factory, listed, listedData))).toEqual({ token: TOKEN, pool: PAIR });
    expect(decodePoolLog(network, log(ACCOUNT, listed, listedData))).toBeNull();
  });

  it('takes an Ammora launch with its curve', () => {
    const topics = encodeEventTopics({
      abi: ammoraFactoryAbi,
      eventName: 'LaunchCreated',
      args: { token: TOKEN, curve: CURVE, creator: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'bytes32' }, { type: 'uint16' }, { type: 'string' }],
      [1n, `0x${'00'.repeat(32)}`, 4, 'ipfs://x'],
    );
    expect(decodeLaunchLog(network, log(network.ammora.factory, topics, data))).toMatchObject({
      launchpad: 'ammora',
      token: TOKEN,
      creator: ACCOUNT,
      curve: CURVE,
    });
  });

  it('takes a Gama.win launch with its curve, from its factory', () => {
    const topics = encodeEventTopics({
      abi: gamaWinFactoryAbi,
      eventName: 'TokenLaunched',
      args: { token: TOKEN, curve: CURVE, creator: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'bool' }, { type: 'bytes32' }],
      [zeroAddress, ACCOUNT, false, `0x${'00'.repeat(32)}`],
    );
    expect(launchLogFilter(network).addresses).toContain(network.gamawin.factory);
    expect(decodeLaunchLog(network, log(network.gamawin.factory, topics, data))).toMatchObject({
      launchpad: 'gamawin',
      token: TOKEN,
      creator: ACCOUNT,
      curve: CURVE,
    });
  });

  it('takes a Custos launch from the launchpad’s event', () => {
    const topics = encodeEventTopics({
      abi: custosLaunchpadAbi,
      eventName: 'LaunchCreated',
      args: { launchId: 19n, creator: ACCOUNT, token: TOKEN },
    }) as Hex[];
    const data = encodeAbiParameters([{ type: 'bool' }, { type: 'string' }], [false, 'https://x']);
    expect(launchLogFilter(network).addresses).toContain(network.custos.launchpad);
    expect(decodeLaunchLog(network, log(network.custos.launchpad, topics, data))).toMatchObject({ launchpad: 'custos', token: TOKEN, creator: ACCOUNT });
  });

  it('takes a Vorda launch from the launchpad\'s event, and its pool from the migration', () => {
    const launchpad = network.vorda.launchpad;
    const created = encodeEventTopics({ abi: vordaLaunchpadAbi, eventName: 'TokenCreated', args: { token: TOKEN, creator: ACCOUNT } }) as Hex[];
    const createdData = encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'string' }, { type: 'uint16' }, { type: 'uint256' }, { type: 'uint256' }],
      ['Test', 'TEST', 'ipfs://x', 100, 1n, 2n],
    );
    expect(launchLogFilter(network).addresses).toContain(launchpad);
    expect(decodeLaunchLog(network, log(launchpad, created, createdData))).toMatchObject({ launchpad: 'vorda', token: TOKEN, creator: ACCOUNT, curve: null, pool: null });
    expect(decodeLaunchLog(network, log(ACCOUNT, created, createdData))).toBeNull();

    const migrated = encodeEventTopics({ abi: vordaLaunchpadAbi, eventName: 'Migrated', args: { token: TOKEN, pair: PAIR } }) as Hex[];
    const migratedData = encodeAbiParameters(Array(3).fill({ type: 'uint256' }), [1n, 2n, 3n]);
    expect(decodePoolLog(network, log(launchpad, migrated, migratedData))).toEqual({ token: TOKEN, pool: PAIR });
    expect(decodePoolLog(network, log(ACCOUNT, migrated, migratedData))).toBeNull();
  });

  it('lists a Giwater pool only when the wallet could trade it', () => {
    const initialize = (currency0: Address, currency1: Address, hooks: Address, fee: number, tickSpacing: bigint) => {
      const topics = encodeEventTopics({
        abi: infinityPoolManagerAbi,
        eventName: 'Initialize',
        args: { id: `0x${'11'.repeat(32)}`, currency0, currency1 },
      }) as Hex[];
      const data = encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint24' }, { type: 'bytes32' }, { type: 'uint160' }, { type: 'int24' }],
        [hooks, fee, `0x${(tickSpacing << 16n).toString(16).padStart(64, '0')}`, 1n << 96n, 0],
      );
      return decodeLaunchLog(network, log(network.giwater.poolManager, topics, data));
    };
    expect(initialize(zeroAddress, TOKEN, zeroAddress, 335, 10n)).toMatchObject({ launchpad: 'giwater', token: TOKEN, creator: zeroAddress, curve: null, pool: null });
    // WETH sorts above this token, so the token is currency0.
    expect(initialize(TOKEN, network.weth, zeroAddress, 2011, 60n)).toMatchObject({ launchpad: 'giwater', token: TOKEN });
    expect(initialize(zeroAddress, TOKEN, ACCOUNT, 335, 10n)).toBeNull();
    expect(initialize(TOKEN, PAIR, zeroAddress, 335, 10n)).toBeNull();
    expect(initialize(zeroAddress, network.weth, zeroAddress, 335, 10n)).toBeNull();
    expect(initialize(zeroAddress, TOKEN, zeroAddress, 3000, 60n)).toBeNull();
  });

  it('decodes a launch from a known factory', () => {
    const { topics, data } = gamaLaunch();
    expect(decodeLaunchLog(network, log(network.gamapad.factory, topics, data))).toMatchObject({
      launchpad: 'gamapad',
      token: TOKEN,
      creator: ACCOUNT,
      curve: CURVE,
      pool: null,
      blockNumber: 42n,
    });
  });

  it('ignores the same event from any other contract', () => {
    const { topics, data } = gamaLaunch();
    expect(decodeLaunchLog(network, log(CURVE, topics, data))).toBeNull();
  });

  const venues = {
    tokenOfCurve: (a: Address) => (a === CURVE ? TOKEN : null),
    tokenOfPool: (a: Address) => (a === CURVE ? TOKEN : null),
    launchpadOf: () => 'giwadotfun' as const,
  };

  it('counts a curve trade only from the curve that token belongs to', () => {
    const topics = encodeEventTopics({
      abi: gamaCurveAbi,
      eventName: 'CurveTrade',
      args: { token: TOKEN, trader: ACCOUNT },
    }) as Hex[];
    const types = [{ type: 'bool' }, ...Array(9).fill({ type: 'uint256' }), { type: 'uint8' }];
    const data = encodeAbiParameters(types, [true, 100n, 99n, 5n, 0n, 0n, 0n, 0n, 0n, 0n, 0]);

    expect(decodeTradeLog(network, log(CURVE, topics, data), venues)).toMatchObject({
      token: TOKEN,
      trader: ACCOUNT,
      isBuy: true,
      ethWei: 100n,
      tokenAmount: 5n,
    });
    // A spoofed event naming the real token from some other contract.
    expect(decodeTradeLog(network, log(ACCOUNT, topics, data), venues)).toBeNull();
  });

  it('counts a GamaLaunchpad trade only from a GamaLaunchpad', () => {
    const topics = encodeEventTopics({
      abi: gamaLaunchpadAbi,
      eventName: 'Trade',
      args: { token: TOKEN, trader: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: 'bool' }, ...Array(7).fill({ type: 'uint256' })],
      [false, 100n, 5n, 1n, 2n, 3n, 4n, 6n],
    );
    expect(decodeTradeLog(network, log(network.gamalaunchpad.launchpads[1]!, topics, data), venues)).toMatchObject({
      token: TOKEN,
      trader: ACCOUNT,
      isBuy: false,
      ethWei: 100n,
      tokenAmount: 5n,
    });
    expect(decodeTradeLog(network, log(ACCOUNT, topics, data), venues)).toBeNull();
  });

  it('counts a Vorda curve trade, which shares GamaLaunchpad\'s topic, only from Vorda\'s launchpad', () => {
    const trade = (isBuy: boolean, emitter: Address = network.vorda.launchpad) =>
      log(
        emitter,
        encodeEventTopics({ abi: vordaLaunchpadAbi, eventName: 'Trade', args: { token: TOKEN, trader: ACCOUNT } }) as Hex[],
        encodeAbiParameters([{ type: 'bool' }, ...Array(7).fill({ type: 'uint256' })], [isBuy, 98n, 500n, 2n, 1n, 1n, 1n, 1n]),
      );
    expect(trade(true).topics[0]).toBe(encodeEventTopics({ abi: gamaLaunchpadAbi, eventName: 'Trade' })[0]);
    expect(decodeTradeLog(network, trade(true), venues)).toMatchObject({ token: TOKEN, trader: ACCOUNT, isBuy: true, ethWei: 98n, tokenAmount: 500n });
    expect(decodeTradeLog(network, trade(false), venues)).toMatchObject({ isBuy: false, ethWei: 98n, tokenAmount: 500n });
    expect(decodeTradeLog(network, trade(true, ACCOUNT), venues)).toBeNull();
  });

  it('reads a V3 swap\'s direction from which side the WETH moved', () => {
    const topics = encodeEventTopics({
      abi: v3PoolAbi,
      eventName: 'Swap',
      args: { sender: ACCOUNT, recipient: ACCOUNT },
    }) as Hex[];
    const encode = (amount0: bigint, amount1: bigint) =>
      encodeAbiParameters(
        [{ type: 'int256' }, { type: 'int256' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }],
        [amount0, amount1, 1n, 1n, 0],
      );
    // TOKEN (0x22…) sorts below WETH (0x42…), so WETH is token1 here.
    expect(decodeTradeLog(network, log(CURVE, topics, encode(-500n, 100n)), venues)).toMatchObject({
      isBuy: true,
      ethWei: 100n,
      tokenAmount: 500n,
    });
    expect(decodeTradeLog(network, log(CURVE, topics, encode(500n, -100n)), venues)).toMatchObject({
      isBuy: false,
      ethWei: 100n,
    });
  });

  it('ignores a swap on a pool no launchpad opened', () => {
    const topics = encodeEventTopics({
      abi: v3PoolAbi,
      eventName: 'Swap',
      args: { sender: ACCOUNT, recipient: ACCOUNT },
    }) as Hex[];
    const data = encodeAbiParameters(
      [{ type: 'int256' }, { type: 'int256' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }],
      [1n, -1n, 1n, 1n, 0],
    );
    expect(decodeTradeLog(network, log(ACCOUNT, topics, data), venues)).toBeNull();
  });

  describe('graduated pools', () => {
    const swapTopics = encodeEventTopics({
      abi: v2PairAbi,
      eventName: 'Swap',
      args: { sender: ACCOUNT, to: ACCOUNT },
    }) as Hex[];
    const swap = (amount0In: bigint, amount1In: bigint, amount0Out: bigint, amount1Out: bigint) =>
      encodeAbiParameters(Array(4).fill({ type: 'uint256' }), [amount0In, amount1In, amount0Out, amount1Out]);

    it('reads a V2 swap\'s direction from which side the WETH moved', () => {
      // TOKEN (0x22…) sorts below WETH (0x42…), so WETH is token1 here.
      expect(decodeTradeLog(network, log(CURVE, swapTopics, swap(0n, 100n, 500n, 0n)), venues)).toMatchObject({
        token: TOKEN,
        isBuy: true,
        ethWei: 100n,
        tokenAmount: 500n,
      });
      expect(decodeTradeLog(network, log(CURVE, swapTopics, swap(500n, 0n, 0n, 100n)), venues)).toMatchObject({
        isBuy: false,
        ethWei: 100n,
        tokenAmount: 500n,
      });
    });

    it('sorts a Joseon pair by Joseon\'s own WETH', () => {
      // 0x3… sorts above Joseon's WETH (0x32…) and below the canonical one (0x42…).
      const token = getAddress('0x3400000000000000000000000000000000000000');
      const joseon = { tokenOfCurve: () => null, tokenOfPool: () => token, launchpadOf: () => 'joseon' as const };
      expect(decodeTradeLog(network, log(CURVE, swapTopics, swap(100n, 0n, 0n, 500n)), joseon)).toMatchObject({
        isBuy: true,
        ethWei: 100n,
        tokenAmount: 500n,
      });
    });

    it('ignores a V2 swap on a pair no launchpad opened', () => {
      expect(decodeTradeLog(network, log(ACCOUNT, swapTopics, swap(0n, 1n, 1n, 0n)), venues)).toBeNull();
    });

    it('decodes a GIWA.MARKETS pool swap', () => {
      const topics = encodeEventTopics({ abi: giwaPumpPoolAbi, eventName: 'Swap', args: { sender: ACCOUNT } }) as Hex[];
      const encode = (ethIn: boolean) =>
        encodeAbiParameters([{ type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [ethIn, 100n, 500n]);
      expect(decodeTradeLog(network, log(CURVE, topics, encode(true)), venues)).toMatchObject({
        isBuy: true,
        ethWei: 100n,
        tokenAmount: 500n,
      });
      expect(decodeTradeLog(network, log(CURVE, topics, encode(false)), venues)).toMatchObject({
        isBuy: false,
        ethWei: 500n,
        tokenAmount: 100n,
      });
    });
  });

  describe('Gama.win', () => {
    const OTHER = getAddress('0x6666666666666666666666666666666666666666');
    const gamaVenues = { ...venues, launchpadOf: (token: Address) => (token === TOKEN ? ('gamawin' as const) : null) };
    const swap = (input: Address, output: Address, spent: bigint, received: bigint, emitter = network.gamawin.tradeRouter) =>
      log(
        emitter,
        encodeEventTopics({ abi: gamaWinRouterAbi, eventName: 'SwapExecuted', args: { owner: ACCOUNT, input, output } }) as Hex[],
        encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [spent, received]),
      );

    it('reads a buy and a sale from the trade router, against ETH', () => {
      expect(decodeTradeLog(network, swap(zeroAddress, TOKEN, 100n, 500n), gamaVenues)).toMatchObject({
        token: TOKEN,
        trader: ACCOUNT,
        isBuy: true,
        ethWei: 100n,
        tokenAmount: 500n,
      });
      expect(decodeTradeLog(network, swap(TOKEN, zeroAddress, 500n, 90n), gamaVenues)).toMatchObject({
        isBuy: false,
        ethWei: 90n,
        tokenAmount: 500n,
      });
    });

    it('ignores a spoofed emitter, a route through another asset, and a token it did not launch', () => {
      expect(decodeTradeLog(network, swap(zeroAddress, TOKEN, 100n, 500n, ACCOUNT), gamaVenues)).toBeNull();
      expect(decodeTradeLog(network, swap(TOKEN, OTHER, 500n, 90n), gamaVenues)).toBeNull();
      expect(decodeTradeLog(network, swap(zeroAddress, OTHER, 100n, 500n), gamaVenues)).toBeNull();
    });
  });

  describe('Custos', () => {
    const launchpad = network.custos.launchpad;
    const token = getContractAddress({ from: launchpad, nonce: 19n });
    const custosVenues = { ...venues, launchpadOf: (address: Address) => (address === token ? ('custos' as const) : null) };
    const trade = (eventName: 'TokensPurchased' | 'TokensSold', emitter: Address = launchpad, id = 19n) =>
      log(
        emitter,
        encodeEventTopics({
          abi: custosLaunchpadAbi,
          eventName,
          args: eventName === 'TokensPurchased' ? { launchId: id, buyer: ACCOUNT } : { launchId: id, seller: ACCOUNT },
        }) as Hex[],
        encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [100n, 500n, 1n, 1n]),
      );

    it('reads buys and sales by launch id, the token being the launchpad’s creation at that id', () => {
      expect(decodeTradeLog(network, trade('TokensPurchased'), custosVenues)).toMatchObject({ token, trader: ACCOUNT, isBuy: true, ethWei: 100n, tokenAmount: 500n });
      expect(decodeTradeLog(network, trade('TokensSold'), custosVenues)).toMatchObject({ token, isBuy: false, ethWei: 500n, tokenAmount: 100n });
    });

    it('ignores another emitter and a launch the index does not hold', () => {
      expect(decodeTradeLog(network, trade('TokensPurchased', ACCOUNT), custosVenues)).toBeNull();
      expect(decodeTradeLog(network, trade('TokensPurchased', launchpad, 20n), custosVenues)).toBeNull();
    });
  });

  describe('Soom', () => {
    const { factory, hook } = network.soom;
    const POOL_ID = `0x${'77'.repeat(32)}` as Hex;
    const soomVenues = { ...venues, launchpadOf: (token: Address) => (token === TOKEN ? ('soom' as const) : null) };
    const swap = (token: Address, isBuy: boolean, emitter: Address = hook) =>
      log(
        emitter,
        encodeEventTopics({ abi: soomHookAbi, eventName: 'Swap', args: { token, trader: ACCOUNT } }) as Hex[],
        encodeAbiParameters(
          [{ type: 'bool' }, ...Array(4).fill({ type: 'uint256' }), { type: 'uint160' }],
          [isBuy, 100n, 500n, 2n, 0n, 1n << 96n],
        ),
      );

    it('takes a launch from the factory\'s event, with no curve or pool address to name', () => {
      const topics = encodeEventTopics({
        abi: soomFactoryAbi,
        eventName: 'Launched',
        args: { token: TOKEN, creator: ACCOUNT, poolId: POOL_ID },
      }) as Hex[];
      const data = encodeAbiParameters(
        [
          { type: 'uint256' },
          { type: 'uint16' },
          { type: 'tuple', components: [{ type: 'uint16' }, { type: 'uint16' }, { type: 'uint16' }] },
          { type: 'bool' },
        ],
        [0n, 200, [3334, 3333, 3333], false],
      );
      expect(launchLogFilter(network).addresses).toContain(factory);
      expect(decodeLaunchLog(network, log(factory, topics, data))).toMatchObject({
        launchpad: 'soom',
        token: TOKEN,
        creator: ACCOUNT,
        curve: null,
        pool: null,
      });
      expect(decodeLaunchLog(network, log(hook, topics, data))).toBeNull();
    });

    it('reads buys and sales from the one hook', () => {
      expect(decodeTradeLog(network, swap(TOKEN, true), soomVenues)).toMatchObject({
        token: TOKEN,
        trader: ACCOUNT,
        isBuy: true,
        ethWei: 100n,
        tokenAmount: 500n,
      });
      expect(decodeTradeLog(network, swap(TOKEN, false), soomVenues)).toMatchObject({ isBuy: false, ethWei: 100n, tokenAmount: 500n });
    });

    it('ignores a spoofed emitter and a token the index does not hold as Soom\'s', () => {
      expect(decodeTradeLog(network, swap(TOKEN, true, ACCOUNT), soomVenues)).toBeNull();
      expect(decodeTradeLog(network, swap(PAIR, true), soomVenues)).toBeNull();
    });
  });

  it('publishes a distinct topic for every trade event', () => {
    expect(new Set(TRADE_TOPICS).size).toBe(TRADE_TOPICS.length);
  });

  describe('a trade made through a router', () => {
    const SELLER = getAddress('0x5555555555555555555555555555555555555555');
    const OTHER = getAddress('0x6666666666666666666666666666666666666666');
    const POOL = CURVE;
    const dex = network.deuslaunch.dexRouter;
    const moved = (token: Address, from: Address, to: Address, value: bigint): RawLog =>
      log(token, encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }], [value]));
    const traded = (isBuy: boolean, trader: Address, tokenAmount = 500n): LaunchTrade => ({
      token: TOKEN,
      trader,
      isBuy,
      ethWei: 100n,
      tokenAmount,
      blockNumber: 42n,
      txHash: `0x${'ab'.repeat(32)}`,
      logIndex: 1,
    });
    const swapLog = log(POOL, [], '0x');

    it('lists every DEX router and the Leviosa router', () => {
      const routers = tradeRouters(network);
      expect(routers).toContain(network.router);
      expect(routers).toContain(network.naruswap.dexRouter);
      expect(routers).toContain(network.gamapad.dexRouter);
      expect(routers).toContain(network.ammora.adapter);
      expect(routers).toContain(network.giwater.adapter);
      expect(routers).toContain(network.ammora.mainRouter);
      expect(routers).toContain(network.vorda.dexRouter);
      expect(routers).toEqual(expect.arrayContaining(network.gamalaunchpad.poolLaunchpads));
      expect(new Set(routers).size).toBe(14 + network.gamalaunchpad.poolLaunchpads.length);
    });

    it('follows a graduated GamaLaunchpad trade through the launchpad that swapped it', () => {
      const launchpad = network.gamalaunchpad.poolLaunchpads[0]!;
      // The pair pays only the launchpad, which hands a buy on and takes a sale in.
      expect(traderBehindRouter(network, swapLog, traded(true, launchpad), [moved(TOKEN, POOL, launchpad, 500n), moved(TOKEN, launchpad, SELLER, 500n)])).toBe(SELLER);
      expect(traderBehindRouter(network, swapLog, traded(false, launchpad), [moved(TOKEN, SELLER, launchpad, 500n), moved(TOKEN, launchpad, POOL, 500n)])).toBe(SELLER);
    });

    it('asks for the tokens\' transfers and the Leviosa router\'s own word', () => {
      const filter = traderEvidenceFilter(network, [TOKEN]);
      expect(filter.addresses).toEqual([TOKEN, network.router]);
      expect(filter.topics).toHaveLength(3);
    });

    it('finds a pool sale\'s seller in the transfer that paid the pool', () => {
      // A DEX router unwraps the proceeds, so the pool names it, and never touches the token.
      const evidence = [moved(network.weth, POOL, dex, 100n), moved(TOKEN, SELLER, POOL, 500n)];
      expect(traderBehindRouter(network, swapLog, traded(false, dex), evidence)).toBe(SELLER);
    });

    it('follows a Gamapad sale back through its router, and a buy out of the pool manager', () => {
      const { hook, poolManager, dexRouter } = network.gamapad;
      const hookLog = log(hook, [], '0x');
      const sale = [moved(TOKEN, SELLER, dexRouter, 500n), moved(TOKEN, dexRouter, poolManager, 500n)];
      expect(traderBehindRouter(network, hookLog, traded(false, dexRouter), sale)).toBe(SELLER);
      expect(traderBehindRouter(network, hookLog, traded(true, dexRouter), [moved(TOKEN, poolManager, SELLER, 500n)])).toBe(SELLER);
    });

    it('follows a Soom buy made through the Leviosa router out of Soom\'s pool manager', () => {
      const { hook, poolManager } = network.soom;
      const hookLog = log(hook, [], '0x');
      // Soom's router pays the wallet straight from the pool manager; the hook names the Leviosa router.
      expect(traderBehindRouter(network, hookLog, traded(true, network.router), [moved(TOKEN, poolManager, SELLER, 500n)])).toBe(SELLER);
      const sale = [moved(TOKEN, SELLER, network.router, 500n), moved(TOKEN, network.router, poolManager, 500n)];
      expect(traderBehindRouter(network, hookLog, traded(false, network.router), sale)).toBe(SELLER);
    });

    it('takes the Leviosa router\'s word for whose trade it carried', () => {
      const sold = encodeEventTopics({ abi: leviosaLaunchRouterAbi, eventName: 'Sold', args: { account: SELLER, token: TOKEN, venue: dex } }) as Hex[];
      const amounts = encodeAbiParameters(Array(3).fill({ type: 'uint256' }), [500n, 99n, 1n]);
      const evidence = [moved(TOKEN, OTHER, POOL, 500n), log(network.router, sold, amounts)];
      expect(traderBehindRouter(network, swapLog, traded(false, dex), evidence)).toBe(SELLER);
      // The same event from any other contract is nobody's word.
      expect(traderBehindRouter(network, swapLog, traded(false, dex), [moved(TOKEN, OTHER, POOL, 500n), log(OTHER, sold, amounts)])).toBe(OTHER);
    });

    it('follows the tokens through the Leviosa router where it left no word', () => {
      const evidence = [moved(TOKEN, SELLER, network.router, 500n), moved(TOKEN, network.router, POOL, 500n)];
      expect(traderBehindRouter(network, swapLog, traded(false, dex), evidence)).toBe(SELLER);
      // A curve pays the router that called it, and the router passes the tokens on.
      const bought = [moved(TOKEN, POOL, network.router, 500n), moved(TOKEN, network.router, SELLER, 500n)];
      expect(traderBehindRouter(network, swapLog, traded(true, network.router), bought)).toBe(SELLER);
    });

    it('tells two sales in one transaction apart by their amounts, and names nobody when it cannot', () => {
      const evidence = [moved(TOKEN, SELLER, POOL, 500n), moved(TOKEN, OTHER, POOL, 700n)];
      expect(traderBehindRouter(network, swapLog, traded(false, dex, 700n), evidence)).toBe(OTHER);
      expect(traderBehindRouter(network, swapLog, traded(false, dex, 600n), evidence)).toBeNull();
      // A transfer tax leaves no exact match, and one payer is still one payer.
      expect(traderBehindRouter(network, swapLog, traded(false, dex, 495n), [moved(TOKEN, SELLER, POOL, 500n)])).toBe(SELLER);
    });

    it('names nobody without evidence in the same transaction', () => {
      const elsewhere = { ...moved(TOKEN, SELLER, POOL, 500n), transactionHash: `0x${'cd'.repeat(32)}` as Hex };
      expect(traderBehindRouter(network, swapLog, traded(false, dex), [elsewhere])).toBeNull();
      expect(traderBehindRouter(network, swapLog, traded(false, dex), [moved(OTHER, SELLER, POOL, 500n)])).toBeNull();
      expect(traderBehindRouter(network, swapLog, traded(false, dex), [moved(TOKEN, zeroAddress, POOL, 500n)])).toBeNull();
    });
  });
});
