// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaDelegate} from "../../src/LeviosaDelegate.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {PolicyRegistry} from "../../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../../src/policy/SessionScope.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";
import {Selectors} from "../utils/Selectors.sol";

interface IGamaCurve {
    function buy(uint256 minOut, uint256 deadline, bool partialFill, uint256 minFill, uint16 maxFeeBps)
        external
        payable
        returns (uint256, uint256, uint256);
    function sell(uint256 amount, uint256 minEthOut, uint256 deadline, uint16 maxFeeBps) external returns (uint256);
    function creatorTaxBps() external view returns (uint16);
}

interface IFeePolicy {
    function baseFeeBps() external view returns (uint16);
}

interface IGamaRouter {
    function dexBuy(address token, uint256 minOut, uint256 deadline, uint16 maxFeeBps, uint24 protoFee, uint160 limit)
        external
        payable
        returns (uint256);
    function dexSell(
        address token,
        uint256 amount,
        uint256 minOut,
        uint256 deadline,
        uint16 maxFeeBps,
        uint24 protoFee,
        uint160 limit
    ) external returns (uint256);
}

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

interface IGamaHook {
    function poolKey(address token) external view returns (PoolKey memory);
    function curveOf(address token) external view returns (address);
}

interface IPoolManager {
    function extsload(bytes32 slot) external view returns (bytes32);
}

/// @dev SwapRouter02: no `deadline` in the struct.
interface ISwapRouter02 {
    struct Params {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(Params calldata params) external payable returns (uint256);
    function unwrapWETH9(uint256 amountMinimum, address recipient) external payable;
    function multicall(bytes[] calldata data) external payable returns (bytes[] memory);
    function pull(address token, uint256 value) external payable;
    function sweepToken(address token, uint256 amountMinimum, address recipient) external payable;
}

/// @dev The original SwapRouter: `deadline` in the struct.
interface ISwapRouter {
    struct Params {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(Params calldata params) external payable returns (uint256);
    function unwrapWETH9(uint256 amountMinimum, address recipient) external payable;
    function multicall(bytes[] calldata data) external payable returns (bytes[] memory);
}

interface IManager {
    function exactInputSingle(address pool, address tokenIn, uint256 amountIn, uint256 minOut, address recipient)
        external
        returns (uint256);
}

interface IWETH9 {
    function deposit() external payable;
}

interface IJoseonCurve {
    function buy(uint256 minTokensOut, uint256 deadline) external payable returns (uint256);
    function sell(uint256 tokenIn, uint256 minEthOut, uint256 deadline) external returns (uint256);
}

interface IJoseonRouter {
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory);
    function swapExactTokensForETH(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory);
}

interface IFloor1Market {
    function buyWithEth(address token, uint256 minTokensOut) external payable;
    function sellToEth(address token, uint256 tokenAmount, uint256 minQuoteOut) external returns (uint256);
}

/// @dev GIWA.MARKETS' pump and GiwaTools share these signatures. Tokens go to the caller.
interface ICurveMarket {
    function buy(address token, uint256 minTokensOut) external payable;
    function sell(address token, uint256 tokensIn, uint256 minEthOut) external;
}

/// @dev A graduated GIWA.MARKETS token's own pool.
interface IGiwaMarketsPool {
    function buy(uint256 minTokensOut, address to) external payable;
    function sell(uint256 tokensIn, uint256 minEthOut, address to) external;
}

/// @dev Sells a token that taxes its transfers: the pair is paid what arrives.
interface IV2TaxRouter {
    function swapExactTokensForETHSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
}

interface IGamaLaunchpad {
    struct Metadata {
        string imageURI;
        string description;
        string twitter;
        string telegram;
        string website;
    }

    function createToken(string calldata name, string calldata symbol, Metadata calldata meta, uint256 minTokensOut)
        external
        payable
        returns (address);
    function setParams(uint256 supply, uint256 curveSupply, uint256 virtualToken, uint256 virtualEth) external;
    function owner() external view returns (address);
    function curves(address token)
        external
        view
        returns (
            address creator,
            uint256 virtualEth,
            uint256 virtualToken,
            uint256 realEth,
            uint256 realToken,
            bool graduated
        );
}

interface IGamaLaunchToken {
    function dexTaxBps() external view returns (uint256);
}

interface IGiwadotfun {
    function buyTokens(address token, uint256 minOut) external payable;
    function sellTokens(address token, uint256 amount, uint256 minNativeOut) external;
}

interface INotus {
    function buy(address token, uint256 minTokensOut) external payable;
    function sell(address token, uint256 tokensIn, uint256 minEthOut) external;
    function quoteBuy(address token, uint256 ethIn) external view returns (uint256);
}

/// @notice Every route against the real launchpads on a GIWA Sepolia fork, from a
///         7702-delegated wallet through the real policy registry.
/// @dev Skipped unless forked, so `forge test` stays offline. The public RPC
///      rate-limits, so run it slowly and pin a block to reuse the fork cache:
///
///        forge test --match-path 'test/fork/*' \
///          --fork-url $GIWA_RPC_URL --fork-block-number <n> \
///          --threads 1 --fork-retries 40 --fork-retry-backoff 3000 --compute-units-per-second 30
contract LaunchVenuesForkTest is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant USER_PK = 0xA11CE5;
    address constant TREASURY = address(0xFEEFEE);
    uint16 constant FEE_BPS = 100;
    uint256 constant ETH_IN = 0.001 ether;

    /// @dev The registry on chain predates per-function listing, so the tests
    ///      deploy the current one over the live oracle and the live limits.
    PolicyRegistry constant LIVE_POLICY = PolicyRegistry(0x16f48e259861cA5a47E98B9f2D547778C6e32E91);
    PolicyRegistry POLICY;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant KRW = 0x67993Af6642151f93055bb051161e68cdD4A361B;
    address constant MANAGER = 0xF267f166aFFBb9BA6d78dEdd7bEf6DB00e300394;
    address constant KRW_WETH_POOL = 0xA00D8e6c50f02072942Aed258D3F3c3556141E2D;
    address constant ATTACKER = address(0xBAD1);
    address constant LIVE_ROUTER = 0x1bca49D0bf659042bBc7Cd708910bf1BF6261482;
    address constant TRADER = address(0x7AD3);

    address constant GAMA_FACTORY = 0xa06afA279a704960e7bFc17d5113a2283dD4E7d4;
    address constant GAMA_ROUTER = 0x01E01B9d070262aD1D4B0a0D894556B4fE7A2e44;
    address constant GAMA_HOOK = 0x1E90eC46D6EA54B8077F09a93A11685C4d7A6acc;
    address constant GAMA_POLICY = 0x5E84dD21CB0db9bf60264c3aa546223F8C69Cccf;
    address constant V4_MANAGER = 0xC889F63b793a0CE059e086aE614ac8E4a15a5e87;
    address constant DEUS_ROUTER = 0x70B359CA97E2bC84543178f1ED487a04DeAC2ba2;
    address constant JAKDU_ROUTER = 0x3D01EC133E8e71aC104FFe011f05c9b4af81C85f;
    address constant JOSEON_FACTORY = 0x33fFaC709Ec1D3Ec8bC8d0655914Aa7DCd7b463F;
    address constant JOSEON_ROUTER = 0xcD4B6582C6964Fae3dF4254cAED959789cFD5d3D;
    address constant JOSEON_WETH = 0x323bbaAfff0518Ca107A73BA9870A426fA550B11;
    address constant FLOOR1_MARKET = 0xf154266Eea85710479fa85D562D2CB86f70CE6e6;
    address constant NOTUS = 0x8E1a1308E3b176528Ee9278d7a531F185F9fBeFD;

    address constant GASOK_ROUTER = 0x6B1E6A114Ff1Cf1428c376d9b1A9010f051d69A1;
    address constant GM_PUMP = 0x540E2F0aE770133e30bB6C1212029B7862b8EE43;
    address constant GDF_LAUNCHPAD = 0xF31CD1c279493275d19c7D75AeA0B918752D3D97;
    address constant GDF_ROUTER = 0xfaBB1215aF50780509468e53C9ae56c395aD6338;
    address constant GIWATOOLS = 0xE96A86951DCcCb30c1aD773B59F2ADbfe2e0ddff;
    address constant GAMA_LAUNCHPAD_V1 = 0xF46502D7e16B8f10E86D2D0C82380bb28A10e06A;
    address constant GAMA_LAUNCHPAD_V2 = 0x55923d4B411A858CE302f19E73632c53E5613411;
    address constant GAMA_LAUNCHPAD_ROUTER = 0x12Cc0c179a214acef40f3F5ad94EC7628DC775AC;
    address constant NARU_ROUTER = 0x50D356c7793D41C8b1d2a668f880D3A87aacE649;

    // Live tokens, one per route.
    address constant GAMA_CURVE_TOKEN = 0x1126CD63CDa4a4fbB900C52EE7C42EcDD431f2d6;
    address constant GAMA_POOL_TOKEN = 0x284676e043DFE4349FBe0979346Ef0d3a45959E3;
    address constant DEUS_TOKEN = 0x2FEE3A56041e35fD5822c3e2E74a81a14b7C8077;
    address constant JAKDU_TOKEN = 0x91BcC93070A7cbCc5286e013B081a99c4c67947D;
    address constant JOSEON_CURVE_TOKEN = 0xaE855C9a34f84f95d3A0d391A49fee134aA1879b;
    address constant JOSEON_CURVE = 0x1e0722b1E48F5870375cf4bf173A1460Ee39fB24;
    address constant JOSEON_POOL_TOKEN = 0x293Afd81E7da6f2Ea6623EEC72F4b6A650d9D668;
    address constant FLOOR1_TOKEN = 0xbc36eF50C3A6EE18Ca7B3f7be82f94b3eEEA4721;
    address constant NOTUS_TOKEN = 0x3B64261EE430f4e8850ffED993E965Ad6fc0FD54;
    address constant GASOK_TOKEN = 0x3D232dE936AdDfadE96BAFc2bB45305932e0C057;
    address constant GM_CURVE_TOKEN = 0x99a63988B4cB8c2D6939e28671CEC3442e32CE52;
    address constant GM_POOL_TOKEN = 0x2617eCD8Af474b41bdc500b224b8Edd827334D1f;
    address constant GM_POOL = 0x4ec599f37d0D854328a5E0ba1b4407421cc87941;
    address constant GDF_CURVE_TOKEN = 0x58849A002c0Ad4111f51B94acB4860d61c88A800;
    address constant GDF_POOL_TOKEN = 0xe2A82C7e3e410e702adEbd4630b024379a4376E1;
    address constant GIWATOOLS_TOKEN = 0x02124eB5A2a41a1997687aa9BFa31727Ef8fa49d;
    address constant GAMA_LAUNCHPAD_CURVE_TOKEN = 0x88c6b54347AEA9627a0173ED4578c0cbcED554fe;
    address constant GAMA_LAUNCHPAD_POOL_TOKEN = 0xcB7A1989B9A077d0C2FA4DA6C60154e3C23D45f6;
    address constant GAMA_LAUNCHPAD_TAXED_TOKEN = 0xbf1d77fb5c101aa87C26161bfe8b7Fd95866153f;
    address constant NARU_TOKEN = 0x0274C57358C3a6b8A08b7297Ba51665c303a471F;

    uint160 constant MIN_SQRT_PRICE = 4295128740;
    uint160 constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970341;

    LeviosaLaunchRouter router;
    LeviosaDelegate delegate;
    address user;
    uint256 deadline;

    modifier forked() {
        if (block.chainid != GIWA_SEPOLIA) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (block.chainid != GIWA_SEPOLIA) return;

        user = vm.addr(USER_PK);
        deadline = block.timestamp + 1 hours;
        vm.deal(user, 1 ether);

        POLICY = new PolicyRegistry(address(this), LIVE_POLICY.oracle());
        (uint256 dailyKrw, uint256 perTxKrw, uint256 stepUpKrw) = LIVE_POLICY.tierLimits(0);
        POLICY.setTierLimits(0, dailyKrw, perTxKrw, stepUpKrw);
        delegate = new LeviosaDelegate(POLICY, SessionScope(address(0)));
        router = new LeviosaLaunchRouter(address(this), TREASURY, FEE_BPS, 0, POLICY, WETH);
        address[] memory gamaLaunchpads = new address[](2);
        gamaLaunchpads[0] = GAMA_LAUNCHPAD_V1;
        gamaLaunchpads[1] = GAMA_LAUNCHPAD_V2;
        LaunchVenueFns.register(
            router,
            LaunchVenueFns.Venues({
                gamaFactory: GAMA_FACTORY,
                gamaRouter: GAMA_ROUTER,
                deusRouter: DEUS_ROUTER,
                jakduRouter: JAKDU_ROUTER,
                joseonFactory: JOSEON_FACTORY,
                joseonRouter: JOSEON_ROUTER,
                floor1Market: FLOOR1_MARKET,
                gasokRouter: GASOK_ROUTER,
                giwaMarketsPump: GM_PUMP,
                giwadotfunRouter: GDF_ROUTER,
                giwaTools: GIWATOOLS,
                gamaLaunchpads: gamaLaunchpads,
                gamaLaunchpadRouter: GAMA_LAUNCHPAD_ROUTER,
                naruswapRouter: NARU_ROUTER
            })
        );

        address[] memory protectedAssets = new address[](2);
        protectedAssets[0] = KRW;
        protectedAssets[1] = WETH;
        POLICY.setTarget(address(router), true, protectedAssets);
        POLICY.setSpender(address(router), true);
        POLICY.setTarget(NOTUS, true, protectedAssets);
        POLICY.setSpender(NOTUS, true);
        POLICY.setTarget(GM_PUMP, true, protectedAssets);
        POLICY.setSpender(GM_PUMP, true);
        POLICY.setTarget(GDF_LAUNCHPAD, true, protectedAssets);
        POLICY.setTarget(MANAGER, true, protectedAssets);
        POLICY.setSpender(MANAGER, false);

        address[] memory self = new address[](1);
        self[0] = KRW;
        POLICY.setTarget(KRW, true, self);
        self[0] = WETH;
        POLICY.setTarget(WETH, true, self);
        POLICY.setCalls(KRW, Selectors.list(IERC20.transfer.selector, IERC20.approve.selector), true);
        POLICY.setCalls(WETH, Selectors.list(IERC20.transfer.selector, IERC20.approve.selector, IWETH9.deposit.selector), true);
        POLICY.setCalls(address(router), Selectors.list(router.buy.selector, router.sell.selector, router.payFee.selector), true);
        POLICY.setCalls(NOTUS, Selectors.list(INotus.buy.selector, INotus.sell.selector), true);
        POLICY.setCalls(GM_PUMP, Selectors.list(ICurveMarket.buy.selector, ICurveMarket.sell.selector), true);
        POLICY.setCalls(GDF_LAUNCHPAD, Selectors.list(IGiwadotfun.buyTokens.selector, IGiwadotfun.sellTokens.selector), true);
        POLICY.setCalls(MANAGER, Selectors.list(IManager.exactInputSingle.selector), true);

        vm.signAndAttachDelegation(address(delegate), USER_PK);
    }

    // --- helpers -----------------------------------------------------------

    function _acct() private view returns (LeviosaDelegate) {
        return LeviosaDelegate(payable(user));
    }

    function _exec(LeviosaDelegate.Call[] memory calls) private {
        address[] memory assets = new address[](0);
        uint256 maxOutflowKrw = POLICY.valueInKrw(address(0), ETH_IN) + 1;
        uint256 nonce = _acct().nonce();
        bytes32 digest = _acct().hashBatch(calls, assets, maxOutflowKrw, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        _acct().execute(calls, assets, maxOutflowKrw, nonce, deadline, abi.encodePacked(r, s, v), "");
    }

    function _net() private pure returns (uint256) {
        return ETH_IN - (ETH_IN * FEE_BPS) / 10_000;
    }

    function _buy(string memory label, address venue, address factory, address token, bytes memory data)
        private
        returns (uint256 tokensOut)
    {
        uint256 treasuryBefore = TREASURY.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(user);
        uint256 ethBefore = user.balance;

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(router),
            value: ETH_IN,
            data: abi.encodeCall(
                LeviosaLaunchRouter.buy,
                (
                    LeviosaLaunchRouter.BuyOrder({
                        venue: venue,
                        curveFactory: factory,
                        token: token,
                        minTokensOut: 1,
                        maxFeeBps: FEE_BPS,
                        deadline: deadline,
                        data: data
                    })
                )
            )
        });
        _exec(calls);

        tokensOut = IERC20(token).balanceOf(user) - balanceBefore;
        console2.log(label, "bought", tokensOut);
        assertGt(tokensOut, 0, "no tokens");
        assertEq(TREASURY.balance - treasuryBefore, (ETH_IN * FEE_BPS) / 10_000, "fee");
        assertEq(ethBefore - user.balance, ETH_IN, "spent");
        assertEq(address(router).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(router)), 0, "router kept tokens");
    }

    function _sell(string memory label, address venue, address factory, address token, uint256 amount, bytes memory data)
        private
    {
        uint256 ethBefore = user.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(user);

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](2);
        calls[0] = LeviosaDelegate.Call({
            to: token,
            value: 0,
            data: abi.encodeCall(IERC20.approve, (address(router), amount))
        });
        calls[1] = LeviosaDelegate.Call({
            to: address(router),
            value: 0,
            data: abi.encodeCall(
                LeviosaLaunchRouter.sell,
                (
                    LeviosaLaunchRouter.SellOrder({
                        venue: venue,
                        curveFactory: factory,
                        token: token,
                        amount: amount,
                        minEthOut: 1,
                        maxFeeBps: 0,
                        deadline: deadline,
                        data: data
                    })
                )
            )
        });
        _exec(calls);

        uint256 ethBack = user.balance - ethBefore;
        console2.log(label, "sold for wei", ethBack);
        assertGt(ethBack, 0, "no ETH back");
        assertEq(balanceBefore - IERC20(token).balanceOf(user), amount, "tokens left");
        assertEq(IERC20(token).allowance(address(router), venue), 0, "venue kept an allowance");
        assertEq(address(router).balance, 0, "router kept ETH");
    }

    function _router02Sale(address token, uint256 amount) private view returns (bytes memory) {
        return abi.encodeCall(
            ISwapRouter02.exactInputSingle,
            (
                ISwapRouter02.Params({
                    tokenIn: token,
                    tokenOut: WETH,
                    fee: 10_000,
                    recipient: address(router),
                    amountIn: amount,
                    amountOutMinimum: 1,
                    sqrtPriceLimitX96: 0
                })
            )
        );
    }

    function _execReverts(LeviosaDelegate.Call[] memory calls, bytes memory reason) private {
        address[] memory assets = new address[](0);
        uint256 maxOutflowKrw = POLICY.valueInKrw(address(0), ETH_IN) + 1;
        uint256 nonce = _acct().nonce();
        bytes32 digest = _acct().hashBatch(calls, assets, maxOutflowKrw, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.expectRevert(reason);
        _acct().execute(calls, assets, maxOutflowKrw, nonce, deadline, sig, "");
    }

    function _approveThenSell(address token, uint256 amount, address venue, bytes memory data)
        private
        view
        returns (LeviosaDelegate.Call[] memory calls)
    {
        LeviosaLaunchRouter.SellOrder memory order = LeviosaLaunchRouter.SellOrder({
            venue: venue,
            curveFactory: address(0),
            token: token,
            amount: amount,
            minEthOut: 0,
            maxFeeBps: 0,
            deadline: deadline,
            data: data
        });
        calls = new LeviosaDelegate.Call[](2);
        calls[0] = LeviosaDelegate.Call({
            to: token,
            value: 0,
            data: abi.encodeCall(IERC20.approve, (address(router), amount))
        });
        calls[1] = LeviosaDelegate.Call({
            to: address(router),
            value: 0,
            data: abi.encodeCall(LeviosaLaunchRouter.sell, (order))
        });
    }

    function _failedCall(uint256 index, bytes memory reason) private pure returns (bytes memory) {
        return abi.encodeWithSelector(LeviosaDelegate.CallFailed.selector, index, reason);
    }

    function _gamaFeeBps(address curve) private view returns (uint16) {
        return IFeePolicy(GAMA_POLICY).baseFeeBps() + IGamaCurve(curve).creatorTaxBps();
    }

    /// @dev PoolManager keeps pools at slot 6; slot0 packs the protocol fee above the tick.
    function _v4ProtocolFee(address token) private view returns (uint24) {
        bytes32 poolId = keccak256(abi.encode(IGamaHook(GAMA_HOOK).poolKey(token)));
        bytes32 slot0 = IPoolManager(V4_MANAGER).extsload(keccak256(abi.encodePacked(poolId, bytes32(uint256(6)))));
        return uint24(uint256(slot0) >> 184);
    }

    // --- routes ------------------------------------------------------------

    function test_gamapadCurve() public forked {
        address curve = IGamaHook(GAMA_HOOK).curveOf(GAMA_CURVE_TOKEN);
        uint16 maxFee = _gamaFeeBps(curve);

        uint256 bought = _buy(
            "gamapad curve",
            curve,
            GAMA_FACTORY,
            GAMA_CURVE_TOKEN,
            abi.encodeCall(IGamaCurve.buy, (1, deadline, false, 0, maxFee))
        );
        uint256 half = bought / 2;
        _sell(
            "gamapad curve",
            curve,
            GAMA_FACTORY,
            GAMA_CURVE_TOKEN,
            half,
            abi.encodeCall(IGamaCurve.sell, (half, 1, deadline, maxFee))
        );
    }

    function test_gamapadGraduatedPool() public forked {
        address curve = IGamaHook(GAMA_HOOK).curveOf(GAMA_POOL_TOKEN);
        uint16 maxFee = _gamaFeeBps(curve);
        uint24 protoFee = _v4ProtocolFee(GAMA_POOL_TOKEN);

        uint256 bought = _buy(
            "gamapad pool",
            GAMA_ROUTER,
            address(0),
            GAMA_POOL_TOKEN,
            abi.encodeCall(IGamaRouter.dexBuy, (GAMA_POOL_TOKEN, 1, deadline, maxFee, protoFee, MIN_SQRT_PRICE))
        );
        uint256 half = bought / 2;
        _sell(
            "gamapad pool",
            GAMA_ROUTER,
            address(0),
            GAMA_POOL_TOKEN,
            half,
            abi.encodeCall(
                IGamaRouter.dexSell, (GAMA_POOL_TOKEN, half, 1, deadline, maxFee, protoFee, MAX_SQRT_PRICE)
            )
        );
    }

    function test_deusLaunch() public forked {
        uint256 bought = _buy(
            "deuslaunch",
            DEUS_ROUTER,
            address(0),
            DEUS_TOKEN,
            abi.encodeCall(
                ISwapRouter02.exactInputSingle,
                (
                    ISwapRouter02.Params({
                        tokenIn: WETH,
                        tokenOut: DEUS_TOKEN,
                        fee: 10_000,
                        recipient: user,
                        amountIn: _net(),
                        amountOutMinimum: 1,
                        sqrtPriceLimitX96: 0
                    })
                )
            )
        );
        uint256 half = bought / 2;
        _sell("deuslaunch", DEUS_ROUTER, address(0), DEUS_TOKEN, half, _router02Sale(DEUS_TOKEN, half));
    }

    function test_jakduPump() public forked {
        uint256 bought = _buy(
            "jakdupump",
            JAKDU_ROUTER,
            address(0),
            JAKDU_TOKEN,
            abi.encodeCall(
                ISwapRouter.exactInputSingle,
                (
                    ISwapRouter.Params({
                        tokenIn: WETH,
                        tokenOut: JAKDU_TOKEN,
                        fee: 10_000,
                        recipient: user,
                        deadline: deadline,
                        amountIn: _net(),
                        amountOutMinimum: 1,
                        sqrtPriceLimitX96: 0
                    })
                )
            )
        );
        uint256 half = bought / 2;
        bytes memory sale = abi.encodeCall(
            ISwapRouter.exactInputSingle,
            (
                ISwapRouter.Params({
                    tokenIn: JAKDU_TOKEN,
                    tokenOut: WETH,
                    fee: 10_000,
                    recipient: address(router),
                    deadline: deadline,
                    amountIn: half,
                    amountOutMinimum: 1,
                    sqrtPriceLimitX96: 0
                })
            )
        );
        _sell("jakdupump", JAKDU_ROUTER, address(0), JAKDU_TOKEN, half, sale);
    }

    function test_joseonCurve() public forked {
        uint256 bought = _buy(
            "joseon curve",
            JOSEON_CURVE,
            JOSEON_FACTORY,
            JOSEON_CURVE_TOKEN,
            abi.encodeCall(IJoseonCurve.buy, (1, deadline))
        );
        uint256 half = bought / 2;
        _sell(
            "joseon curve",
            JOSEON_CURVE,
            JOSEON_FACTORY,
            JOSEON_CURVE_TOKEN,
            half,
            abi.encodeCall(IJoseonCurve.sell, (half, 1, deadline))
        );
    }

    function test_joseonGraduatedPool() public forked {
        address[] memory path = new address[](2);
        path[0] = JOSEON_WETH;
        path[1] = JOSEON_POOL_TOKEN;
        uint256 bought = _buy(
            "joseon pool",
            JOSEON_ROUTER,
            address(0),
            JOSEON_POOL_TOKEN,
            abi.encodeCall(IJoseonRouter.swapExactETHForTokens, (1, path, user, deadline))
        );
        uint256 half = bought / 2;
        path[0] = JOSEON_POOL_TOKEN;
        path[1] = JOSEON_WETH;
        _sell(
            "joseon pool",
            JOSEON_ROUTER,
            address(0),
            JOSEON_POOL_TOKEN,
            half,
            abi.encodeCall(IJoseonRouter.swapExactTokensForETH, (half, 1, path, address(router), deadline))
        );
    }

    function test_floor1() public forked {
        uint256 bought = _buy(
            "floor1",
            FLOOR1_MARKET,
            address(0),
            FLOOR1_TOKEN,
            abi.encodeCall(IFloor1Market.buyWithEth, (FLOOR1_TOKEN, 1))
        );
        uint256 half = bought / 2;
        _sell(
            "floor1",
            FLOOR1_MARKET,
            address(0),
            FLOOR1_TOKEN,
            half,
            abi.encodeCall(IFloor1Market.sellToEth, (FLOOR1_TOKEN, half, 1))
        );
    }

    /// @dev Notus refuses transfers between third parties until graduation, so
    ///      the wallet trades directly and pays the fee in the same batch.
    function test_notusDirect() public forked {
        uint256 fee = (ETH_IN * FEE_BPS) / 10_000;
        uint256 treasuryBefore = TREASURY.balance;

        LeviosaDelegate.Call[] memory buys = new LeviosaDelegate.Call[](2);
        buys[0] = LeviosaDelegate.Call({
            to: address(router),
            value: fee,
            data: abi.encodeCall(LeviosaLaunchRouter.payFee, (NOTUS_TOKEN))
        });
        buys[1] = LeviosaDelegate.Call({
            to: NOTUS,
            value: ETH_IN - fee,
            data: abi.encodeCall(INotus.buy, (NOTUS_TOKEN, 1))
        });
        _exec(buys);

        uint256 bought = IERC20(NOTUS_TOKEN).balanceOf(user);
        console2.log("notus bought", bought);
        assertGt(bought, 0);
        assertEq(TREASURY.balance - treasuryBefore, fee);

        // The launch token itself stays unlisted: the sale's approval reaches
        // Notus through the allowed-spender exception.
        uint256 half = bought / 2;
        uint256 ethBefore = user.balance;
        LeviosaDelegate.Call[] memory sells = new LeviosaDelegate.Call[](2);
        sells[0] = LeviosaDelegate.Call({
            to: NOTUS_TOKEN,
            value: 0,
            data: abi.encodeCall(IERC20.approve, (NOTUS, half))
        });
        sells[1] = LeviosaDelegate.Call({
            to: NOTUS,
            value: 0,
            data: abi.encodeCall(INotus.sell, (NOTUS_TOKEN, half, 1))
        });
        _exec(sells);
        assertGt(user.balance, ethBefore);
    }

    /// @dev A launchpad that locks tokens to its curve: the wallet calls it
    ///      directly and pays the fee alongside, in one signed batch.
    function _directBuy(string memory label, address venue, address token, bytes memory data) private returns (uint256) {
        uint256 fee = (ETH_IN * FEE_BPS) / 10_000;
        uint256 treasuryBefore = TREASURY.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(user);

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](2);
        calls[0] = LeviosaDelegate.Call({
            to: address(router),
            value: fee,
            data: abi.encodeCall(LeviosaLaunchRouter.payFee, (token))
        });
        calls[1] = LeviosaDelegate.Call({to: venue, value: ETH_IN - fee, data: data});
        _exec(calls);

        uint256 bought = IERC20(token).balanceOf(user) - balanceBefore;
        console2.log(label, "bought", bought);
        assertGt(bought, 0, "no tokens");
        assertEq(TREASURY.balance - treasuryBefore, fee, "fee");
        return bought;
    }

    function _directSell(string memory label, address token, LeviosaDelegate.Call[] memory calls, uint256 amount)
        private
    {
        uint256 ethBefore = user.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(user);
        _exec(calls);
        console2.log(label, "sold for wei", user.balance - ethBefore);
        assertGt(user.balance, ethBefore, "no ETH back");
        assertEq(balanceBefore - IERC20(token).balanceOf(user), amount, "tokens left");
    }

    function test_gasok() public forked {
        uint256 bought = _buy(
            "gasok",
            GASOK_ROUTER,
            address(0),
            GASOK_TOKEN,
            abi.encodeCall(
                ISwapRouter02.exactInputSingle,
                (
                    ISwapRouter02.Params({
                        tokenIn: WETH,
                        tokenOut: GASOK_TOKEN,
                        fee: 10_000,
                        recipient: user,
                        amountIn: _net(),
                        amountOutMinimum: 1,
                        sqrtPriceLimitX96: 0
                    })
                )
            )
        );
        uint256 half = bought / 2;
        _sell("gasok", GASOK_ROUTER, address(0), GASOK_TOKEN, half, _router02Sale(GASOK_TOKEN, half));
    }

    function test_giwaMarketsCurveDirect() public forked {
        uint256 bought = _directBuy(
            "giwa.markets curve", GM_PUMP, GM_CURVE_TOKEN, abi.encodeCall(ICurveMarket.buy, (GM_CURVE_TOKEN, 1))
        );
        uint256 half = bought / 2;
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](2);
        calls[0] =
            LeviosaDelegate.Call({to: GM_CURVE_TOKEN, value: 0, data: abi.encodeCall(IERC20.approve, (GM_PUMP, half))});
        calls[1] = LeviosaDelegate.Call({
            to: GM_PUMP,
            value: 0,
            data: abi.encodeCall(ICurveMarket.sell, (GM_CURVE_TOKEN, half, 1))
        });
        _directSell("giwa.markets curve", GM_CURVE_TOKEN, calls, half);
    }

    /// @dev Vouched by the pump: the router reads the pool from curves(token) word 7.
    function test_giwaMarketsGraduatedPool() public forked {
        uint256 bought = _buy(
            "giwa.markets pool", GM_POOL, GM_PUMP, GM_POOL_TOKEN, abi.encodeCall(IGiwaMarketsPool.buy, (1, user))
        );
        uint256 half = bought / 2;
        _sell(
            "giwa.markets pool",
            GM_POOL,
            GM_PUMP,
            GM_POOL_TOKEN,
            half,
            abi.encodeCall(IGiwaMarketsPool.sell, (half, 1, address(router)))
        );
    }

    function test_giwadotfunCurveDirect() public forked {
        uint256 bought = _directBuy(
            "giwadotfun curve",
            GDF_LAUNCHPAD,
            GDF_CURVE_TOKEN,
            abi.encodeCall(IGiwadotfun.buyTokens, (GDF_CURVE_TOKEN, 1))
        );
        uint256 half = bought / 2;
        // The sale burns the tokens: no approval.
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: GDF_LAUNCHPAD,
            value: 0,
            data: abi.encodeCall(IGiwadotfun.sellTokens, (GDF_CURVE_TOKEN, half, 1))
        });
        _directSell("giwadotfun curve", GDF_CURVE_TOKEN, calls, half);
    }

    function test_giwadotfunGraduatedPool() public forked {
        address[] memory path = new address[](2);
        path[0] = WETH;
        path[1] = GDF_POOL_TOKEN;
        uint256 bought = _buy(
            "giwadotfun pool",
            GDF_ROUTER,
            address(0),
            GDF_POOL_TOKEN,
            abi.encodeCall(IJoseonRouter.swapExactETHForTokens, (1, path, user, deadline))
        );
        uint256 half = bought / 2;
        path[0] = GDF_POOL_TOKEN;
        path[1] = WETH;
        _sell(
            "giwadotfun pool",
            GDF_ROUTER,
            address(0),
            GDF_POOL_TOKEN,
            half,
            abi.encodeCall(IJoseonRouter.swapExactTokensForETH, (half, 1, path, address(router), deadline))
        );
    }

    function test_giwaTools() public forked {
        uint256 bought = _buy(
            "giwatools", GIWATOOLS, address(0), GIWATOOLS_TOKEN, abi.encodeCall(ICurveMarket.buy, (GIWATOOLS_TOKEN, 1))
        );
        uint256 half = bought / 2;
        _sell(
            "giwatools",
            GIWATOOLS,
            address(0),
            GIWATOOLS_TOKEN,
            half,
            abi.encodeCall(ICurveMarket.sell, (GIWATOOLS_TOKEN, half, 1))
        );
    }

    function test_gamaLaunchpadCurve() public forked {
        uint256 bought = _buy(
            "gamalaunchpad curve",
            GAMA_LAUNCHPAD_V1,
            address(0),
            GAMA_LAUNCHPAD_CURVE_TOKEN,
            abi.encodeCall(ICurveMarket.buy, (GAMA_LAUNCHPAD_CURVE_TOKEN, 1))
        );
        uint256 half = bought / 2;
        _sell(
            "gamalaunchpad curve",
            GAMA_LAUNCHPAD_V1,
            address(0),
            GAMA_LAUNCHPAD_CURVE_TOKEN,
            half,
            abi.encodeCall(ICurveMarket.sell, (GAMA_LAUNCHPAD_CURVE_TOKEN, half, 1))
        );
    }

    /// @dev The second launchpad's only token has graduated, so launch one here.
    function test_gamaLaunchpadSecondCurve() public forked {
        address token = _launchOnGama(2_000_000_000_000_000);
        uint256 bought =
            _buy("gamalaunchpad v2 curve", GAMA_LAUNCHPAD_V2, address(0), token, abi.encodeCall(ICurveMarket.buy, (token, 1)));
        uint256 half = bought / 2;
        _sell(
            "gamalaunchpad v2 curve",
            GAMA_LAUNCHPAD_V2,
            address(0),
            token,
            half,
            abi.encodeCall(ICurveMarket.sell, (token, half, 1))
        );
    }

    /// @dev A buy bigger than the curve graduates the token inside the trade. The
    ///      launchpad refunds the rest to the router, which passes it on, and the
    ///      fee stays on the whole order.
    function test_gamaLaunchpadBuyThatGraduates() public forked {
        address token = _launchOnGama(100_000_000_000_000);
        uint256 treasuryBefore = TREASURY.balance;
        uint256 ethBefore = user.balance;

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(router),
            value: ETH_IN,
            data: abi.encodeCall(
                LeviosaLaunchRouter.buy,
                (
                    LeviosaLaunchRouter.BuyOrder({
                        venue: GAMA_LAUNCHPAD_V2,
                        curveFactory: address(0),
                        token: token,
                        minTokensOut: 1,
                        maxFeeBps: FEE_BPS,
                        deadline: deadline,
                        data: abi.encodeCall(ICurveMarket.buy, (token, 1))
                    })
                )
            )
        });
        _exec(calls);

        (,,,,, bool graduated) = IGamaLaunchpad(GAMA_LAUNCHPAD_V2).curves(token);
        uint256 spent = ethBefore - user.balance;
        console2.log("gamalaunchpad graduating buy spent", spent);
        assertTrue(graduated, "not graduated");
        assertEq(IERC20(token).balanceOf(user), 800_000_000 ether, "curve supply");
        assertEq(TREASURY.balance - treasuryBefore, (ETH_IN * FEE_BPS) / 10_000, "fee");
        assertLt(spent, ETH_IN, "no refund");
        assertEq(address(router).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(router)), 0, "router kept tokens");
    }

    function test_gamaLaunchpadGraduatedPool() public forked {
        _gamaPoolRoundTrip("gamalaunchpad pool", GAMA_LAUNCHPAD_POOL_TOKEN);
    }

    /// @dev The tax comes out of the transfer, so a sale only works through the
    ///      supporting variant. The floor is measured in the wallet regardless.
    function test_gamaLaunchpadTaxedPool() public forked {
        address token = GAMA_LAUNCHPAD_TAXED_TOKEN;
        assertEq(IGamaLaunchToken(token).dexTaxBps(), 100);
        uint256 taxBefore = IERC20(token).balanceOf(token);
        _gamaPoolRoundTrip("gamalaunchpad taxed pool", token);
        assertGt(IERC20(token).balanceOf(token), taxBefore, "no tax");
    }

    /// @dev Why the plain sale is not listed: the pair sees less than the router quoted.
    function test_gamaLaunchpadTaxedTokenBreaksAPlainSale() public forked {
        address token = GAMA_LAUNCHPAD_TAXED_TOKEN;
        deal(token, user, 1000e18);
        address[] memory path = new address[](2);
        path[0] = token;
        path[1] = WETH;

        vm.startPrank(user);
        IERC20(token).approve(GAMA_LAUNCHPAD_ROUTER, 1000e18);
        vm.expectRevert(bytes("UniswapV2: K"));
        IJoseonRouter(GAMA_LAUNCHPAD_ROUTER).swapExactTokensForETH(1000e18, 1, path, user, deadline);
        vm.stopPrank();
    }

    function _gamaPoolRoundTrip(string memory label, address token) private {
        address[] memory path = new address[](2);
        path[0] = WETH;
        path[1] = token;
        uint256 bought = _buy(
            label,
            GAMA_LAUNCHPAD_ROUTER,
            address(0),
            token,
            abi.encodeCall(IJoseonRouter.swapExactETHForTokens, (1, path, user, deadline))
        );
        uint256 half = bought / 2;
        path[0] = token;
        path[1] = WETH;
        _sell(
            label,
            GAMA_LAUNCHPAD_ROUTER,
            address(0),
            token,
            half,
            abi.encodeCall(
                IV2TaxRouter.swapExactTokensForETHSupportingFeeOnTransferTokens,
                (half, 1, path, address(router), deadline)
            )
        );
    }

    function test_naruswap() public forked {
        address[] memory path = new address[](2);
        path[0] = WETH;
        path[1] = NARU_TOKEN;
        uint256 bought = _buy(
            "naruswap",
            NARU_ROUTER,
            address(0),
            NARU_TOKEN,
            abi.encodeCall(IJoseonRouter.swapExactETHForTokens, (1, path, user, deadline))
        );
        uint256 half = bought / 2;
        path[0] = NARU_TOKEN;
        path[1] = WETH;
        _sell(
            "naruswap",
            NARU_ROUTER,
            address(0),
            NARU_TOKEN,
            half,
            abi.encodeCall(IJoseonRouter.swapExactTokensForETH, (half, 1, path, address(router), deadline))
        );
    }

    /// @dev The registrations `AddVenues.s.sol` broadcasts, on the router that is live
    ///      today rather than a fresh one, proved with a plain wallet.
    function test_addVenuesOnTheLiveRouter() public forked {
        LeviosaLaunchRouter live = LeviosaLaunchRouter(payable(LIVE_ROUTER));
        address[] memory pads = new address[](2);
        pads[0] = GAMA_LAUNCHPAD_V1;
        pads[1] = GAMA_LAUNCHPAD_V2;
        vm.startPrank(live.owner());
        LaunchVenueFns.registerGamaLaunchpad(live, pads, GAMA_LAUNCHPAD_ROUTER);
        LaunchVenueFns.registerNaruswap(live, NARU_ROUTER);
        vm.stopPrank();

        address[] memory buyPath = new address[](2);
        buyPath[0] = WETH;
        buyPath[1] = NARU_TOKEN;
        address[] memory sellPath = new address[](2);
        sellPath[0] = NARU_TOKEN;
        sellPath[1] = WETH;

        uint256 bought = _liveBuy(
            live,
            NARU_ROUTER,
            NARU_TOKEN,
            abi.encodeCall(IJoseonRouter.swapExactETHForTokens, (1, buyPath, TRADER, deadline))
        );
        _liveSell(
            live,
            NARU_ROUTER,
            NARU_TOKEN,
            bought,
            abi.encodeCall(IJoseonRouter.swapExactTokensForETH, (bought, 1, sellPath, address(live), deadline))
        );

        bought = _liveBuy(
            live,
            GAMA_LAUNCHPAD_V1,
            GAMA_LAUNCHPAD_CURVE_TOKEN,
            abi.encodeCall(ICurveMarket.buy, (GAMA_LAUNCHPAD_CURVE_TOKEN, 1))
        );
        _liveSell(
            live,
            GAMA_LAUNCHPAD_V1,
            GAMA_LAUNCHPAD_CURVE_TOKEN,
            bought,
            abi.encodeCall(ICurveMarket.sell, (GAMA_LAUNCHPAD_CURVE_TOKEN, bought, 1))
        );

        buyPath[1] = GAMA_LAUNCHPAD_TAXED_TOKEN;
        sellPath[0] = GAMA_LAUNCHPAD_TAXED_TOKEN;
        bought = _liveBuy(
            live,
            GAMA_LAUNCHPAD_ROUTER,
            GAMA_LAUNCHPAD_TAXED_TOKEN,
            abi.encodeCall(IJoseonRouter.swapExactETHForTokens, (1, buyPath, TRADER, deadline))
        );
        _liveSell(
            live,
            GAMA_LAUNCHPAD_ROUTER,
            GAMA_LAUNCHPAD_TAXED_TOKEN,
            bought,
            abi.encodeCall(
                IV2TaxRouter.swapExactTokensForETHSupportingFeeOnTransferTokens,
                (bought, 1, sellPath, address(live), deadline)
            )
        );
    }

    function _liveBuy(LeviosaLaunchRouter live, address venue, address token, bytes memory data)
        private
        returns (uint256 tokensOut)
    {
        vm.deal(TRADER, 1 ether);
        address treasury = live.treasury();
        uint256 treasuryBefore = treasury.balance;
        uint16 feeBps = live.buyFeeBps();
        vm.prank(TRADER);
        (tokensOut,) = live.buy{value: ETH_IN}(
            LeviosaLaunchRouter.BuyOrder({
                venue: venue,
                curveFactory: address(0),
                token: token,
                minTokensOut: 1,
                maxFeeBps: feeBps,
                deadline: deadline,
                data: data
            })
        );
        assertEq(IERC20(token).balanceOf(TRADER), tokensOut, "tokens");
        assertEq(treasury.balance - treasuryBefore, (ETH_IN * feeBps) / 10_000, "fee");
    }

    function _liveSell(LeviosaLaunchRouter live, address venue, address token, uint256 amount, bytes memory data)
        private
    {
        uint256 ethBefore = TRADER.balance;
        vm.startPrank(TRADER);
        IERC20(token).approve(address(live), amount);
        live.sell(
            LeviosaLaunchRouter.SellOrder({
                venue: venue,
                curveFactory: address(0),
                token: token,
                amount: amount,
                minEthOut: 1,
                maxFeeBps: live.sellFeeBps(),
                deadline: deadline,
                data: data
            })
        );
        vm.stopPrank();
        assertGt(TRADER.balance, ethBefore, "no ETH back");
        assertEq(IERC20(token).balanceOf(TRADER), 0, "tokens left");
    }

    /// @dev Launches a token on the second launchpad, at a virtual reserve of its own.
    function _launchOnGama(uint256 virtualEth) private returns (address token) {
        IGamaLaunchpad launchpad = IGamaLaunchpad(GAMA_LAUNCHPAD_V2);
        vm.prank(launchpad.owner());
        launchpad.setParams(1_000_000_000 ether, 800_000_000 ether, 1_073_000_000 ether, virtualEth);
        token = launchpad.createToken("Fork", "FORK", IGamaLaunchpad.Metadata("", "", "", "", ""), 0);
    }

    // --- attacks, on the real venues ---------------------------------------

    /// @dev A listed token, any spender: nothing moves in the batch, so only the
    ///      allowance itself gives it away.
    function test_attack_approvalToAStrangerCannotSurvive() public forked {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: KRW,
            value: 0,
            data: abi.encodeCall(IERC20.approve, (ATTACKER, type(uint256).max))
        });
        _execReverts(
            calls,
            abi.encodeWithSelector(LeviosaDelegate.DanglingApproval.selector, KRW, ATTACKER, type(uint256).max)
        );
    }

    /// @dev SwapRouter02 will pull from its caller and sweep to anyone. A launch
    ///      token has no price, so nothing here is ever measured.
    function test_attack_launchTokenCannotBeSweptToAThirdParty() public forked {
        deal(DEUS_TOKEN, user, 1000e18);
        bytes[] memory steps = new bytes[](2);
        steps[0] = abi.encodeCall(ISwapRouter02.pull, (DEUS_TOKEN, 1000e18));
        steps[1] = abi.encodeCall(ISwapRouter02.sweepToken, (DEUS_TOKEN, 0, ATTACKER));

        _execReverts(
            _approveThenSell(DEUS_TOKEN, 1000e18, DEUS_ROUTER, abi.encodeCall(ISwapRouter02.multicall, (steps))),
            _failedCall(
                1,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.VenueFnNotAllowed.selector, DEUS_ROUTER, ISwapRouter02.pull.selector
                )
            )
        );
    }

    function test_attack_saleCannotPayAThirdParty() public forked {
        deal(DEUS_TOKEN, user, 1000e18);
        bytes memory sale = abi.encodeCall(
            ISwapRouter02.exactInputSingle,
            (
                ISwapRouter02.Params({
                    tokenIn: DEUS_TOKEN,
                    tokenOut: WETH,
                    fee: 10_000,
                    recipient: ATTACKER,
                    amountIn: 1000e18,
                    amountOutMinimum: 0,
                    sqrtPriceLimitX96: 0
                })
            )
        );
        _execReverts(
            _approveThenSell(DEUS_TOKEN, 1000e18, DEUS_ROUTER, sale),
            _failedCall(
                1,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.RecipientNotAllowed.selector,
                    ISwapRouter02.exactInputSingle.selector,
                    uint256(uint160(ATTACKER))
                )
            )
        );
    }

    /// @dev Listed for sales through the router, never to pay anyone else.
    function test_attack_gamaLaunchpadSaleCannotPayAThirdParty() public forked {
        address token = GAMA_LAUNCHPAD_POOL_TOKEN;
        deal(token, user, 1000e18);
        address[] memory path = new address[](2);
        path[0] = token;
        path[1] = WETH;
        _execReverts(
            _approveThenSell(
                token,
                1000e18,
                GAMA_LAUNCHPAD_ROUTER,
                abi.encodeCall(
                    IV2TaxRouter.swapExactTokensForETHSupportingFeeOnTransferTokens,
                    (1000e18, 1, path, ATTACKER, deadline)
                )
            ),
            _failedCall(
                1,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.RecipientNotAllowed.selector,
                    IV2TaxRouter.swapExactTokensForETHSupportingFeeOnTransferTokens.selector,
                    uint256(uint160(ATTACKER))
                )
            )
        );
    }

    function test_attack_naruswapSaleCannotPayAThirdParty() public forked {
        deal(NARU_TOKEN, user, 10e18);
        address[] memory path = new address[](2);
        path[0] = NARU_TOKEN;
        path[1] = WETH;
        _execReverts(
            _approveThenSell(
                NARU_TOKEN,
                10e18,
                NARU_ROUTER,
                abi.encodeCall(IJoseonRouter.swapExactTokensForETH, (10e18, 1, path, ATTACKER, deadline))
            ),
            _failedCall(
                1,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.RecipientNotAllowed.selector,
                    IJoseonRouter.swapExactTokensForETH.selector,
                    uint256(uint160(ATTACKER))
                )
            )
        );
    }

    /// @dev A launchpad's own launch call pays its caller, but it is not a trade.
    function test_attack_gamaLaunchpadOnlyTrades() public forked {
        bytes memory launch = abi.encodeCall(
            IGamaLaunchpad.createToken, ("Fork", "FORK", IGamaLaunchpad.Metadata("", "", "", "", ""), 0)
        );
        deal(GAMA_LAUNCHPAD_CURVE_TOKEN, user, 1000e18);
        _execReverts(
            _approveThenSell(GAMA_LAUNCHPAD_CURVE_TOKEN, 1000e18, GAMA_LAUNCHPAD_V1, launch),
            _failedCall(
                1,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.VenueFnNotAllowed.selector,
                    GAMA_LAUNCHPAD_V1,
                    IGamaLaunchpad.createToken.selector
                )
            )
        );
    }

    /// @dev The manager takes a free recipient, so it may not be handed a token
    ///      nobody measures, through the approve exception or otherwise.
    function test_attack_managerCannotBeApprovedOnALaunchToken() public forked {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: DEUS_TOKEN,
            value: 0,
            data: abi.encodeCall(IERC20.approve, (MANAGER, 1000e18))
        });
        _execReverts(calls, abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, DEUS_TOKEN));
    }

    /// @dev WETH used to go unobserved on a batch that named only the manager.
    function test_attack_wethLeavingThroughTheManagerIsMeasured() public forked {
        deal(WETH, user, 1 ether);
        vm.prank(user);
        IERC20(WETH).approve(MANAGER, 1 ether);

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: MANAGER,
            value: 0,
            data: abi.encodeCall(IManager.exactInputSingle, (KRW_WETH_POOL, WETH, 1 ether, 0, ATTACKER))
        });
        _execReverts(
            calls,
            abi.encodeWithSelector(
                LeviosaDelegate.OutflowExceedsDeclared.selector,
                POLICY.valueInKrw(WETH, 1 ether),
                POLICY.valueInKrw(address(0), ETH_IN) + 1
            )
        );
    }

    /// @dev Selling WETH for a token is a buy that skips the fee.
    function test_attack_wethCannotBeSoldForAFreeBuy() public forked {
        uint256 amount = ETH_IN;
        bytes memory swap = abi.encodeCall(
            ISwapRouter02.exactInputSingle,
            (
                ISwapRouter02.Params({
                    tokenIn: WETH,
                    tokenOut: DEUS_TOKEN,
                    fee: 10_000,
                    recipient: user,
                    amountIn: amount,
                    amountOutMinimum: 1,
                    sqrtPriceLimitX96: 0
                })
            )
        );
        LeviosaDelegate.Call[] memory sale = _approveThenSell(WETH, amount, DEUS_ROUTER, swap);
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](3);
        calls[0] = LeviosaDelegate.Call({to: WETH, value: amount, data: abi.encodeCall(IWETH9.deposit, ())});
        calls[1] = sale[0];
        calls[2] = sale[1];
        _execReverts(
            calls,
            _failedCall(2, abi.encodeWithSelector(LeviosaLaunchRouter.ProtectedToken.selector, WETH))
        );
    }

    /// @dev Unwrapped WETH landing here used to read as a refund, and waive the fee.
    function test_attack_venueCannotUnwrapIntoTheRouter() public forked {
        bytes[] memory steps = new bytes[](2);
        steps[0] = abi.encodeCall(
            ISwapRouter02.exactInputSingle,
            (
                ISwapRouter02.Params({
                    tokenIn: WETH,
                    tokenOut: DEUS_TOKEN,
                    fee: 10_000,
                    recipient: user,
                    amountIn: _net(),
                    amountOutMinimum: 1,
                    sqrtPriceLimitX96: 0
                })
            )
        );
        steps[1] = abi.encodeCall(ISwapRouter02.unwrapWETH9, (0, address(router)));

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(router),
            value: ETH_IN,
            data: abi.encodeCall(
                LeviosaLaunchRouter.buy,
                (
                    LeviosaLaunchRouter.BuyOrder({
                        venue: DEUS_ROUTER,
                        curveFactory: address(0),
                        token: DEUS_TOKEN,
                        minTokensOut: 1,
                        maxFeeBps: FEE_BPS,
                        deadline: deadline,
                        data: abi.encodeCall(ISwapRouter02.multicall, (steps))
                    })
                )
            )
        });
        _execReverts(
            calls,
            _failedCall(
                0,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.VenueFnNotAllowed.selector, DEUS_ROUTER, ISwapRouter02.unwrapWETH9.selector
                )
            )
        );
    }

    /// @dev KRW sent this way would skip Verified Transfer, even while measured.
    function test_attack_protectedAssetNeverEntersTheRouter() public forked {
        deal(KRW, user, 1000e18);
        bytes memory swap = abi.encodeCall(ISwapRouter02.pull, (KRW, 1000e18));
        _execReverts(
            _approveThenSell(KRW, 1000e18, DEUS_ROUTER, swap),
            _failedCall(1, abi.encodeWithSelector(LeviosaLaunchRouter.ProtectedToken.selector, KRW))
        );
    }
}
