import { parseAbi } from 'viem';

/**
 * The slice of each launchpad's ABI this module calls.
 *
 * Verified sources back Gamapad, DeusLaunch, JakduPump, Joseon.fun, Notus,
 * GamaLaunchpad and Naruswap. Floor1's trades come from its published SDK, and its
 * views from the market's bytecode and live reads. Gasok, GIWA.MARKETS, Giwadotfun
 * and GiwaTools are unverified on the explorer: their signatures come from their
 * own frontends, and each one was checked against bytecode, live reads and a
 * forked round trip (`packages/contracts/test/fork`).
 */

export const gamaFactoryAbi = parseAbi([
  'function curveOf(address token) view returns (address)',
  'event LaunchCreated(address indexed token, address indexed curve, address indexed creator, address feeRecipient, bytes32 metadataHash, bytes32 economicsHash, uint16 creatorTaxBps, uint16 protocolShareBps, uint256 virtualEth, uint256 graduationEth)',
]);

export const gamaCurveAbi = parseAbi([
  'function phase() view returns (uint8)',
  'function reserveEth() view returns (uint256)',
  'function graduationEth() view returns (uint256)',
  'function creatorTaxBps() view returns (uint16)',
  'function quoteBuy(uint256 ethIn, bool allowPartialFill) view returns (uint256 tokensOut, uint256 spentWei, uint256 refundWei, uint256 totalFeeWei)',
  'function buy(uint256 minTokensOut, uint256 deadline, bool allowPartialFill, uint256 minFillTokensPerEthWad, uint16 maxTotalFeeBps) payable returns (uint256 tokensOut, uint256 spentWei, uint256 refundWei)',
  'function sell(uint256 tokenAmount, uint256 minEthOut, uint256 deadline, uint16 maxTotalFeeBps) returns (uint256 ethOut)',
  'event CurveTrade(address indexed token, address indexed trader, bool isBuy, uint256 grossEthWei, uint256 netEthWei, uint256 tokenAmount, uint256 baseFeeWei, uint256 creatorTaxWei, uint256 protocolFeeWei, uint256 creatorFeeWei, uint256 reserveEthWei, uint256 tokenReserveBaseUnits, uint8 phase)',
]);

export const gamaFeePolicyAbi = parseAbi(['function baseFeeBps() view returns (uint16)']);

export const gamaHookAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function poolKey(address token) view returns (PoolKey key)',
  'event DexTrade(address indexed token, address indexed trader, bool isBuy, uint256 grossEthWei, uint256 netEthWei, uint256 tokenAmount, uint256 baseFeeWei, uint256 creatorTaxWei, uint256 protocolFeeWei, uint256 creatorFeeWei)',
]);

export const gamaRouterAbi = parseAbi([
  'function dexBuy(address token, uint256 minTokensOut, uint256 deadline, uint16 maxTotalFeeBps, uint24 expectedDexProtocolFee, uint160 sqrtPriceLimitX96) payable returns (uint256 tokensOut)',
  'function dexSell(address token, uint256 tokenIn, uint256 minEthOut, uint256 deadline, uint16 maxTotalFeeBps, uint24 expectedDexProtocolFee, uint160 sqrtPriceLimitX96) returns (uint256 ethOut)',
]);

export const poolManagerAbi = parseAbi(['function extsload(bytes32 slot) view returns (bytes32)']);

export const deusFactoryAbi = parseAbi([
  'struct LaunchedToken { address token; address deployer; address pairedToken; address positionManager; uint256 positionId; uint256 dexId; uint256 launchConfigId; uint256 restrictionsEndBlock; uint256 supply; bool isToken0; uint24 poolFee; bool exists; uint256 initialBuyAmount; }',
  'function getLaunchedToken(address token) view returns (LaunchedToken)',
  'function graduationStatus(address token) view returns (uint256 pairedPrincipal, uint256 threshold, bool graduated)',
  'event TokenLaunched(address indexed token, address indexed deployer, address indexed dexFactory, address pairToken, address pool, uint256 dexId, uint256 launchConfigId, uint256 positionId, uint256 restrictionsEndBlock, uint256 initialBuyAmount)',
]);

export const deusTokenAbi = parseAbi([
  'function maxWalletLimit() view returns (uint256)',
  'function maxTxLimit() view returns (uint256)',
]);

export const jakduFactoryAbi = parseAbi([
  'event LaunchCreated(address indexed token, address indexed pool, address indexed creator, address vault, uint256 tokenId, string metadataURI, uint256 totalSupply, uint24 fee, int24 tickLower, int24 tickUpper, uint160 initialSqrtPriceX96, uint256 depositedTokenAmount, uint256 deadTokenAmount)',
]);

export const v2FactoryAbi = parseAbi([
  'function getPair(address tokenA, address tokenB) view returns (address pair)',
  'event PairCreated(address indexed token0, address indexed token1, address pair, uint256 index)',
]);

export const v2PairAbi = parseAbi([
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)',
]);

export const v3FactoryAbi = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
]);

export const v3PoolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function token0() view returns (address)',
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
]);

/** Uniswap's SwapRouter02: no `deadline` in the swap struct. */
export const swapRouter02Abi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

/** The original SwapRouter: `deadline` in the swap struct. */
export const swapRouterAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

/** A Uniswap V2 style router: JoseonSwap, Giwadotfun's DEX, GamaLaunchpad's and Naruswap. */
export const v2RouterAbi = parseAbi([
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
]);

export const joseonRegistryAbi = parseAbi([
  'function launches(address token) view returns (address token, address creator, address bondingCurve, address dexPair, uint256 createdAt, uint256 graduatedAt, uint256 initialSupply, uint256 curveSupply, uint256 dexSupply, uint8 state)',
  'event LaunchRegistered(address indexed token, address indexed creator, address indexed bondingCurve, address dexPair)',
]);

export const joseonCurveAbi = parseAbi([
  'function getProgress() view returns (uint256)',
  'function getCurrentPrice() view returns (uint256)',
  'function realEthReserve() view returns (uint256)',
  'function buy(uint256 minTokensOut, uint256 deadline) payable returns (uint256 tokenOut)',
  'function sell(uint256 tokenIn, uint256 minEthOut, uint256 deadline) returns (uint256 netEthOut)',
  'event TokenBought(address indexed buyer, uint256 ethUsed, uint256 fee, uint256 tokenOut, uint256 ethRefunded)',
  'event TokenSold(address indexed seller, uint256 tokenIn, uint256 grossEthOut, uint256 fee, uint256 netEthOut)',
]);

export const floor1MarketAbi = parseAbi([
  'function buyWithEth(address token, uint256 minTokensOut) payable',
  'function sellToEth(address token, uint256 tokenAmount, uint256 minQuoteOut) returns (uint256 quoteOut)',
  'function curve(address token) view returns (address creator, address quote, address pool, uint256 virtualQuote, uint256 virtualToken, uint256 realQuote, uint256 realToken, uint256 graduationQuote, uint256 finalVirtualQuote, uint256 finalVirtualToken, uint24 poolFee, int24 tickSpacing, uint16 curveFeeBps, uint16 protocolFeeShareBps, uint16 creatorFeeShareBps, uint8 status)',
  'function quoteBuy(address token, uint256 quoteIn) view returns (uint256 tokensOut, uint256 protocolFee, uint256 creatorFee)',
  'event Trade(address indexed token, address indexed trader, address indexed quote, bool isBuy, uint256 quoteAmount, uint256 tokenAmount, uint256 realQuote, uint256 realToken, uint256 protocolFee, uint256 creatorFee)',
]);

export const floor1FactoryAbi = parseAbi([
  'event Launched(address indexed token, address indexed creator, address indexed quote, string name, string symbol, string metadataURI, uint256 supply, uint16 creatorFeeShareBps)',
]);

export const notusAbi = parseAbi([
  'function curves(address token) view returns (uint256 vEth, uint256 vToken, uint256 realEth, uint256 sold, bool graduated, address creator, address quoteAsset)',
  'function currentPrice(address token) view returns (uint256)',
  'function quoteBuy(address token, uint256 ethIn) view returns (uint256)',
  'function quoteSell(address token, uint256 tokensIn) view returns (uint256)',
  'function feeBps() view returns (uint256)',
  'function CURVE_SUPPLY() view returns (uint256)',
  'function buy(address token, uint256 minTokensOut) payable',
  'function sell(address token, uint256 tokensIn, uint256 minEthOut)',
  'event TokenCreated(address indexed token, address indexed creator, string name, string symbol)',
  'event Bought(address indexed token, address indexed buyer, uint256 ethIn, uint256 tokensOut, uint256 fee)',
  'event Sold(address indexed token, address indexed seller, uint256 tokensIn, uint256 ethOut, uint256 fee)',
]);

export const gasokLaunchpadAbi = parseAbi([
  'event TokenCreated(address indexed token, address indexed creator, address pool, uint256 lpTokenId, uint256 supply)',
]);

export const giwaPumpAbi = parseAbi([
  'function curves(address token) view returns (address creator, uint256 vToken, uint256 vEth, uint256 realEth, uint256 sold, uint256 createdAt, bool graduated, address pool)',
  'function progressBps(address token) view returns (uint256)',
  'function quoteBuy(address token, uint256 ethIn) view returns (uint256)',
  'function quoteSell(address token, uint256 tokensIn) view returns (uint256)',
  'function FEE_BPS() view returns (uint256)',
  'function buy(address token, uint256 minTokensOut) payable',
  'function sell(address token, uint256 tokensIn, uint256 minEthOut)',
  'event TokenCreated(address indexed token, address indexed creator, string name, string symbol, string metadata, uint256 timestamp)',
  'event Graduated(address indexed token, address indexed pair, uint256 lpAmount, uint256 tokenLiquidity, uint256 quoteLiquidity)',
  'event Trade(address indexed token, address indexed trader, bool isBuy, uint256 ethAmount, uint256 tokenAmount, uint256 vEthAfter, uint256 vTokenAfter, uint256 realEthAfter, uint256 soldAfter, uint256 timestamp)',
]);

/** The pool a graduated GIWA.MARKETS token trades on. One per token. */
export const giwaPumpPoolAbi = parseAbi([
  'function reserveEth() view returns (uint256)',
  'function reserveToken() view returns (uint256)',
  'function buy(uint256 minTokensOut, address to) payable',
  'function sell(uint256 tokensIn, uint256 minEthOut, address to)',
  'event Swap(address indexed sender, bool ethIn, uint256 amountIn, uint256 amountOut)',
]);

export const giwadotfunAbi = parseAbi([
  'function getTokenInfo(address token) view returns (address tokenAddress, address creator, uint256 createdAt, uint256 nativeCollected, uint256 tokensSold, bool graduated, address pair, uint256 lpAmount)',
  'function getProgress(address token) view returns (uint256)',
  'function getBuyQuote(address token, uint256 nativeIn) view returns (uint256 tokensOut, uint256 fee)',
  'function getSellQuote(address token, uint256 tokensIn) view returns (uint256 nativeOut, uint256 fee)',
  'function buyTokens(address token, uint256 minOut) payable',
  'function sellTokens(address token, uint256 amount, uint256 minNativeOut)',
  'event TokenCreated(address indexed token, address indexed creator, uint256 ts)',
  'event TokenBought(address indexed token, address indexed buyer, uint256 nativeIn, uint256 tokOut, uint256 price, uint256 refund, uint256 ts)',
  'event TokenSold(address indexed token, address indexed seller, uint256 tokensIn, uint256 nativeOut, uint256 price, uint256 ts)',
]);

export const giwaToolsAbi = parseAbi([
  'function tokens(address token) view returns (address creator, string name, string symbol, string description, string logoUri, string websiteUri, string twitterUri, string telegramUri, uint256 creatorFeeBps, uint256 virtualEthReserve, uint256 virtualTokenReserve, uint256 realEthReserve, uint256 tokensSold, bool isGraduated, address dexPair, uint256 createdAt)',
  'function getProgress(address token) view returns (uint256)',
  'function buy(address token, uint256 minTokensOut) payable',
  'function sell(address token, uint256 tokenAmount, uint256 minEthOut)',
  'event TokenCreated(address indexed token, address indexed creator, string name, string symbol, uint256 createdAt, uint256 creatorFeeBps)',
  'event TokensBought(address indexed token, address indexed buyer, uint256 ethIn, uint256 tokensOut, uint256 fee, uint256 price)',
  'event TokensSold(address indexed token, address indexed seller, uint256 tokensIn, uint256 ethOut, uint256 fee, uint256 price)',
]);

export const gamaLaunchpadAbi = parseAbi([
  'struct Metadata { string imageURI; string description; string twitter; string telegram; string website; }',
  'function curves(address token) view returns (address creator, uint256 virtualEth, uint256 virtualToken, uint256 realEth, uint256 realToken, bool graduated)',
  'function curveSupply() view returns (uint256)',
  'function tradeFeeBps() view returns (uint256)',
  // Only on the later launchpads: each token's own fee, on top of `tradeFeeBps`, for curve and pool trades alike.
  'function creatorFees(address token) view returns (address recipient, uint256 bps)',
  'function buy(address token, uint256 minTokensOut) payable returns (uint256)',
  'function sell(address token, uint256 tokenAmount, uint256 minEthOut) returns (uint256 ethOut)',
  'event TokenCreated(address indexed token, address indexed creator, string name, string symbol, Metadata meta, address pair, uint256 virtualEth, uint256 virtualToken, uint256 curveSupply)',
  'event Trade(address indexed token, address indexed trader, bool isBuy, uint256 ethAmount, uint256 tokenAmount, uint256 fee, uint256 virtualEth, uint256 virtualToken, uint256 realEth, uint256 realToken)',
]);

/** Absent from tokens of the first GamaLaunchpad, which pay no DEX tax. */
export const gamaLaunchTokenAbi = parseAbi([
  'function pair() view returns (address)',
  'function dexTaxBps() view returns (uint256)',
]);

export const naruFactoryAbi = parseAbi([
  'function isIssued(address token) view returns (bool)',
  'event TokenIssued(address indexed token, address indexed issuer, string name, string symbol, uint256 totalSupply, bytes32 identityRef, string metadataURI)',
  'event TokenListed(address indexed token, address indexed pair, uint256 tokenAmount, uint256 ethAmount, address lpRecipient)',
]);

/** Ammora's launch factory. Verified against live reads and a forked round trip. */
export const ammoraFactoryAbi = parseAbi([
  'function curveForToken(address token) view returns (address)',
  'event LaunchCreated(address indexed token, address indexed curve, address indexed creator, uint256 configId, bytes32 configHash, uint16 protocolVersion, string metadataURI)',
]);

export const ammoraCurveAbi = parseAbi([
  'struct SwapResult { uint256 amountIn; uint256 amountOut; uint256 amountLeft; uint256 nextSqrtPrice; }',
  'function status() view returns (uint8)',
  'function quoteToken() view returns (address)',
  'function quoteReserve() view returns (uint256)',
  'function migrationQuoteThreshold() view returns (uint256)',
  'function currentFeeBps() view returns (uint256)',
  'function canonicalPool() view returns (address)',
  'function quoteExactInput(uint256 includedAmountIn, bool baseForQuote) view returns (SwapResult result, uint256 fee)',
  'event Swap(address indexed trader, bool indexed baseForQuote, bool exactInput, uint256 amountIn, uint256 amountOut, uint256 fee, uint256 amountLeft, uint128 nextSqrtPrice, address recipient)',
]);

/** The pool an Ammora curve migrates to, compounding or concentrated alike. */
export const ammoraPoolAbi = parseAbi([
  'function quoteExactIn(address tokenIn, uint256 amountIn) view returns (uint256 amountOut)',
  'function currentFeeBps() view returns (uint256)',
]);

export const ammoraRouterAbi = parseAbi([
  'function swapPoolExactInNative(address pool, uint256 minimumAmountOut, address recipient, uint256 deadline, address referrer) payable returns (uint256 amountOut)',
  'function swapPoolExactInForNative(address pool, address tokenIn, uint256 amountIn, uint256 minimumNativeOut, address recipient, uint256 deadline, address referrer) returns (uint256 nativeOut)',
]);

/** `LeviosaAmmoraAdapter`: wraps ETH for a curve, which is priced in WETH. */
export const ammoraAdapterAbi = parseAbi([
  'function buy(address recipient, uint256 minTokensOut, address curve) payable returns (uint256 tokensOut)',
  'function sell(address recipient, uint256 amount, uint256 minEthOut, address curve) returns (uint256 ethOut)',
]);

/** PancakeSwap Infinity's concentrated liquidity pool manager, as Giwater runs it. */
export const infinityPoolManagerAbi = parseAbi([
  'function getSlot0(bytes32 id) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 id) view returns (uint128)',
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, address hooks, uint24 fee, bytes32 parameters, uint160 sqrtPriceX96, int24 tick)',
]);

/** `LeviosaInfinityAdapter`: one swap on an Infinity pool, recipient first. */
export const infinityAdapterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; address hooks; address poolManager; uint24 fee; bytes32 parameters; }',
  'function buy(address recipient, uint256 minTokensOut, PoolKey key) payable returns (uint256 tokensOut)',
  'function sell(address recipient, uint256 amount, uint256 minEthOut, PoolKey key) returns (uint256 ethOut)',
]);

/**
 * Gama.win, redeployed in November 2026 and apart from Gamapad. Unverified: its
 * web app's ABIs, checked against live reads and a forked round trip.
 */
export const gamaWinFactoryAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct Launch { address curve; address quote; address creator; uint8 phase; bool rewardMode; uint128 pendingQuote; uint128 pendingTokens; uint256 positionId; PoolKey key; bytes32 commitment; }',
  'function launch(address token) view returns (Launch)',
  'error UnknownLaunch()',
  'event TokenLaunched(address indexed token, address indexed curve, address indexed creator, address quote, address creatorRecipient, bool rewardMode, bytes32 commitment)',
]);

/** The one manager that holds every Gama.win curve and graduated pool, keyed by pool id. */
export const gamaWinPoolManagerAbi = parseAbi([
  'struct Terms { uint128 supply; uint128 sale; uint128 target; }',
  'struct LaunchConfig { address token; address curve; address quote; address escrow; address creators; address policy; address originalDeployer; address initialCreator; Terms terms; uint16 curveFeeBps; uint16 poolFeeBps; uint16 creatorTaxBps; uint16 holderFeeBps; uint16 protocolShareBps; uint16 maxBuyBps; uint16 maxWalletBps; uint8 antiSnipeDuration; bool rewardMode; }',
  'struct Seed { uint160 sqrtPriceX96; int24 tickLower; int24 tickUpper; uint128 liquidity; uint128 amount0; uint128 amount1; uint128 dust0; uint128 dust1; }',
  'struct CurveState { Terms terms; Seed seed; uint256 priceRoot; uint128 sold; uint128 principal; uint256 roundingQuote; uint128 lockedTokenDust; uint128 quoteDust; int24 spacing; bool tokenIs0; bool graduated; }',
  'function launchState(bytes32 id) view returns (LaunchConfig config, CurveState state, uint256)',
  'function poolState(bytes32 id) view returns (uint160 sqrtPriceX96, int24 tick, uint24 fee, uint128 liquidity)',
]);

/** One launch hop reaches a token's curve or its graduated pool alike. `trade` pays its caller. */
export const gamaWinRouterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct Hop { address launch; PoolKey pool; address manager; }',
  'struct TradeRequest { address input; address output; uint128 amount; uint128 minimum; uint48 deadline; Hop[] hops; }',
  'function trade(TradeRequest request) payable returns (uint256 spent, uint256 received)',
  'event SwapExecuted(address indexed owner, address indexed input, address indexed output, uint256 spent, uint256 received)',
]);

/**
 * Custos's one launchpad: every curve lives in it, keyed by launch id, and a
 * curve never closes or graduates. Unverified on the explorer; its web app's ABI,
 * whose bytecode matches the chain's byte for byte.
 */
export const custosLaunchpadAbi = parseAbi([
  'struct Launch { address creator; address token; string name; string symbol; string metadataURI; uint256 totalSupply; uint256 tokenReserve; uint256 quoteReserve; uint256 raised; uint64 startAt; uint64 endAt; bool curated; bool finalized; }',
  'function launchCount() view returns (uint256)',
  'function getLaunch(uint256 id) view returns (Launch)',
  'function quoteFor(uint256 id, uint256 ethIn) view returns (uint256)',
  'function quoteSell(uint256 id, uint256 tokensIn) view returns (uint256)',
  'function buy(uint256 id, uint256 minOut) payable returns (uint256)',
  'function sell(uint256 id, uint256 amount, uint256 minOut, uint256 deadline) returns (uint256)',
  'event LaunchCreated(uint256 indexed launchId, address indexed creator, address indexed token, bool curated, string metadataURI)',
  'event TokensPurchased(uint256 indexed launchId, address indexed buyer, uint256 quoteIn, uint256 tokensOut, uint256 quoteReserve, uint256 tokenReserve)',
  'event TokensSold(uint256 indexed launchId, address indexed seller, uint256 tokensIn, uint256 quoteOut, uint256 quoteReserve, uint256 tokenReserve)',
]);

/**
 * Vorda's one launchpad: every curve lives in it, keyed by token. Verified on the
 * explorer. Its `Trade` has GamaLaunchpad's signature, so the two share a topic.
 */
export const vordaLaunchpadAbi = parseAbi([
  'struct Curve { address creator; uint16 creatorFeeBps; bool graduated; bool migrated; uint64 createdAt; address adapter; uint256 virtualEth; uint256 virtualToken; uint256 realEth; uint256 tokensSold; }',
  'function getCurve(address token) view returns (Curve)',
  'function platformFeeBps() view returns (uint256)',
  'function buy(address token, uint256 minTokensOut, address referrer) payable returns (uint256 tokensOut)',
  'function sell(address token, uint256 tokenAmount, uint256 minEthOut, address referrer) returns (uint256 ethOut)',
  'event TokenCreated(address indexed token, address indexed creator, string name, string symbol, string uri, uint16 creatorFeeBps, uint256 virtualEth, uint256 virtualToken)',
  'event Trade(address indexed token, address indexed trader, bool isBuy, uint256 ethAmount, uint256 tokenAmount, uint256 fee, uint256 virtualEth, uint256 virtualToken, uint256 realEth, uint256 tokensSold)',
  'event Migrated(address indexed token, address indexed pair, uint256 ethAmount, uint256 tokenAmount, uint256 liquidity)',
]);

/**
 * Soom's factory: every launch opens a Uniswap v4 pool in the same transaction,
 * so there is no curve and nothing graduates. Verified on the explorer.
 * `launchOf` answers zeros for a token it never launched.
 */
export const soomFactoryAbi = parseAbi([
  'struct FeeSplit { uint16 creator; uint16 holders; uint16 burn; }',
  'struct LaunchRecord { address creator; uint32 configId; uint16 feeBps; FeeSplit split; bool verifiedAtLaunch; uint40 createdAt; bytes32 poolId; }',
  'function launchOf(address token) view returns (LaunchRecord)',
  'function launchCount() view returns (uint256)',
  'event Launched(address indexed token, address indexed creator, bytes32 indexed poolId, uint256 configId, uint16 feeBps, FeeSplit split, bool verified)',
]);

/**
 * The one hook every Soom pool shares. It charges each launch's fee in ETH, asks
 * the launch's modules about each trade, and reports every trade in `Swap`, naming
 * the wallet behind Soom's own router and the calling contract otherwise.
 */
export const soomHookAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct FeeSplit { uint16 creator; uint16 holders; uint16 burn; }',
  'function poolKeyOf(address token) view returns (PoolKey key)',
  'function launches(bytes32 poolId) view returns (address token, int24 tickSpacing, bool initialized, uint16 feeBps, uint16 protocolShareBps, uint16 maxImpactBps, uint8 moduleCount, FeeSplit split, uint16 snipeStartBps, uint8 snipeWindow, uint40 createdAt, uint160 openSqrtPriceX96)',
  'function modulesOf(bytes32 poolId) view returns (address[] modules)',
  'function tradeTerms(address token, address trader, bool isBuy) view returns (uint256 feeBps, uint256 extraBps, uint256 snipeBps, address refusedBy)',
  'event Swap(address indexed token, address indexed trader, bool isBuy, uint256 ethAmount, uint256 tokenAmount, uint256 fee, uint256 snipeTax, uint160 sqrtPriceX96)',
]);

/** Soom's router. A buy pays `recipient` and refunds its caller; a sale pulls from its caller and pays `recipient`. */
export const soomRouterAbi = parseAbi([
  'function buy(address token, uint256 minTokensOut, address recipient, uint256 deadline) payable returns (uint256 tokensOut)',
  'function sell(address token, uint256 tokensIn, uint256 minQuoteOut, address recipient, uint256 deadline) returns (uint256 quoteOut)',
]);

/** Soom's `WalletCap` module: what one trader may still buy of a pool while its cap is on. */
export const soomWalletCapAbi = parseAbi([
  'function capOn(bytes32 id) view returns (bool)',
  'function roomOf(bytes32 id, address trader) view returns (uint256)',
]);

/**
 * Reverts a trade can hit below the router, by the contract that raises them.
 * `Slippage()`, `ZeroAmount()` and `Paused()` are shared across venues.
 */
export const venueErrorsAbi = parseAbi([
  'error LaunchBlockBuyBlocked(address recipient)',
  'error MaxWalletExceeded(address account, uint256 balance, uint256 limit)',
  'error MaxTxExceeded(address recipient, uint256 attempted, uint256 limit)',
  'error Slippage()',
  'error NotActive()',
  'error InsufficientLiquidity()',
  'error Paused()',
  'error NotWeth()',
  'error FeeOnTransfer()',
  'error UnknownToken()',
  'error AlreadyGraduated()',
  'error WrongPayment()',
  'error NotGraduated()',
  'error BuyLimitExceeded()',
  'error TradingClosed()',
  'error InvalidRoute()',
  'error MinimumNotMet()',
  'error SlippageExceeded()',
  'error DeadlineExpired()',
  'error AmountTooLarge()',
  'error AmountTooSmall()',
  'error Expired()',
  'error IncompleteFill()',
  'error EnforcedPause()',
  'error InvalidParam()',
  'error InsufficientGasForMigration()',
  // Uniswap v4 wraps whatever a hook reverts with.
  'error WrappedError(address target, bytes4 selector, bytes reason, bytes details)',
  // Soom: its router, its hook and the modules the hook asks.
  'error Slippage(uint256 actual, uint256 limit)',
  'error UnknownLaunch()',
  'error PartialFill()',
  'error AboveOpeningPrice()',
  'error NotEnoughGas()',
  'error ModuleRefused(address module, bytes reason)',
  'error NotVerified(address trader)',
  'error CapExceeded(address trader, uint256 room)',
]);
