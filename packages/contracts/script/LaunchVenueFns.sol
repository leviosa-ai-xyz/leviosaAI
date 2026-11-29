// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";

/// @notice Every venue the router trades on and every function it may forward
///         there. The deploy script and the fork suite both read this, so what
///         the forks prove is what goes live.
/// @dev The second argument of each `_fn` is the head word naming the recipient.
///      Curves and launchpad markets pay their caller, so they name none. Each
///      entry is the whole of what the SDK encodes in `launchpad/orders.ts`: a
///      DEX router's `pull`, `sweepToken` and `unwrapWETH9` stay off this list.
library LaunchVenueFns {
    struct Venues {
        address gamaFactory;
        address gamaRouter;
        address deusRouter;
        address jakduRouter;
        address joseonFactory;
        address joseonRouter;
        address floor1Market;
        address gasokRouter;
        address giwaMarketsPump;
        address giwadotfunRouter;
        address giwaTools;
        address[] gamaLaunchpads;
        address gamaLaunchpadRouter;
        address naruswapRouter;
    }

    string private constant ROUTER02_SWAP =
        "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))";
    string private constant ROUTER_SWAP =
        "exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))";
    string private constant V2_BUY = "swapExactETHForTokens(uint256,address[],address,uint256)";

    function register(LeviosaLaunchRouter router, Venues memory v) internal {
        router.setCurveFactory(v.gamaFactory, bytes4(keccak256("curveOf(address)")), 0);
        _fn(router, v.gamaFactory, "buy(uint256,uint256,bool,uint256,uint16)");
        _fn(router, v.gamaFactory, "sell(uint256,uint256,uint256,uint16)");

        router.setVenue(v.gamaRouter, true);
        _fn(router, v.gamaRouter, "dexBuy(address,uint256,uint256,uint16,uint24,uint160)");
        _fn(router, v.gamaRouter, "dexSell(address,uint256,uint256,uint256,uint16,uint24,uint160)");

        _v3Router(router, v.deusRouter, ROUTER02_SWAP);
        _v3Router(router, v.gasokRouter, ROUTER02_SWAP);
        _v3Router(router, v.jakduRouter, ROUTER_SWAP);

        router.setCurveFactory(v.joseonFactory, bytes4(keccak256("curveFor(address)")), 0);
        _fn(router, v.joseonFactory, "buy(uint256,uint256)");
        _fn(router, v.joseonFactory, "sell(uint256,uint256,uint256)");

        _v2Router(router, v.joseonRouter);
        _v2Router(router, v.giwadotfunRouter);

        router.setVenue(v.floor1Market, true);
        _fn(router, v.floor1Market, "buyWithEth(address,uint256)");
        _fn(router, v.floor1Market, "sellToEth(address,uint256,uint256)");

        // GIWA.MARKETS: curves(token) = (creator, vToken, vEth, realEth, sold,
        // createdAt, graduated, pool). A graduated token trades on `pool`.
        router.setCurveFactory(v.giwaMarketsPump, bytes4(keccak256("curves(address)")), 7);
        _fn(router, v.giwaMarketsPump, "buy(uint256,address)", 1);
        _fn(router, v.giwaMarketsPump, "sell(uint256,uint256,address)", 2);

        router.setVenue(v.giwaTools, true);
        _fn(router, v.giwaTools, "buy(address,uint256)");
        _fn(router, v.giwaTools, "sell(address,uint256,uint256)");

        registerGamaLaunchpad(router, v.gamaLaunchpads, v.gamaLaunchpadRouter);
        registerNaruswap(router, v.naruswapRouter);
    }

    /// @notice Curves that pay their caller, and the V2 router tokens graduate to.
    /// @dev The second launchpad's tokens tax every transfer through their pair, which
    ///      a plain `swapExactTokensForETH` cannot survive. The supporting variant
    ///      also serves the untaxed first launchpad, so it is the only sale listed.
    function registerGamaLaunchpad(LeviosaLaunchRouter router, address[] memory launchpads, address dexRouter)
        internal
    {
        for (uint256 i; i < launchpads.length; ++i) {
            router.setVenue(launchpads[i], true);
            _fn(router, launchpads[i], "buy(address,uint256)");
            _fn(router, launchpads[i], "sell(address,uint256,uint256)");
        }

        router.setVenue(dexRouter, true);
        _fn(router, dexRouter, V2_BUY, 2);
        _fn(
            router,
            dexRouter,
            "swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)",
            3
        );
    }

    function registerNaruswap(LeviosaLaunchRouter router, address dexRouter) internal {
        _v2Router(router, dexRouter);
    }

    /// @notice Giwater, through {LeviosaInfinityAdapter}. Both calls name the recipient first.
    function registerGiwater(LeviosaLaunchRouter router, address adapter) internal {
        router.setVenue(adapter, true);
        _fn(router, adapter, "buy(address,uint256,(address,address,address,address,uint24,bytes32))", 0);
        _fn(router, adapter, "sell(address,uint256,uint256,(address,address,address,address,uint24,bytes32))", 0);
    }

    /// @notice Ammora: a bonding curve through {LeviosaAmmoraAdapter}, and the pool
    ///         a curve migrates to through Ammora's own native router.
    /// @dev The native router also offers curve trades, but its registry refuses
    ///      the live curves, so those are not listed.
    function registerAmmora(LeviosaLaunchRouter router, address adapter, address nativeRouter) internal {
        router.setVenue(adapter, true);
        _fn(router, adapter, "buy(address,uint256,address)", 0);
        _fn(router, adapter, "sell(address,uint256,uint256,address)", 0);
        registerAmmoraRouter(router, nativeRouter);
    }

    /// @notice One of Ammora's native routers: the one migrated curves trade
    ///         through, or the main one, which alone trades the pools Ammora
    ///         opened itself. Both take the same two calls, recipient named.
    function registerAmmoraRouter(LeviosaLaunchRouter router, address nativeRouter) internal {
        router.setVenue(nativeRouter, true);
        _fn(router, nativeRouter, "swapPoolExactInNative(address,uint256,address,uint256,address)", 2);
        _fn(
            router,
            nativeRouter,
            "swapPoolExactInForNative(address,address,uint256,uint256,address,uint256,address)",
            4
        );
    }

    /// @notice Gama.win, through its own trade router: one launch hop reaches a
    ///         token's curve or its graduated pool alike.
    /// @dev The request names no recipient: `trade` pays its caller. `tradeFor`
    ///      buys for an address the calldata names, so it stays off the list.
    function registerGamaWin(LeviosaLaunchRouter router, address tradeRouter) internal {
        router.setVenue(tradeRouter, true);
        _fn(router, tradeRouter, "trade((address,address,uint128,uint128,uint48,(address,(address,address,uint24,int24,address),address)[]))");
    }

    /// @notice Custos: one launchpad holds every curve, keyed by launch id. Both
    ///         calls pay their caller, and a curve never closes or graduates.
    function registerCustos(LeviosaLaunchRouter router, address launchpad) internal {
        router.setVenue(launchpad, true);
        _fn(router, launchpad, "buy(uint256,uint256)");
        _fn(router, launchpad, "sell(uint256,uint256,uint256,uint256)");
    }

    /// @notice Vorda: one launchpad holds every curve, and a curve that sells out
    ///         moves to Vorda's own V2 fork. Both curve calls pay their caller.
    /// @dev Each curve call also names a referrer, which no word check could pin
    ///      to zero. Vorda pays a referrer out of its own fee, never the trader's
    ///      ETH, and binds a trader to the first one named for good, so the SDK
    ///      names none and `AddVorda.s.sol` makes the router's first trade itself.
    function registerVorda(LeviosaLaunchRouter router, address launchpad, address dexRouter) internal {
        router.setVenue(launchpad, true);
        _fn(router, launchpad, "buy(address,uint256,address)");
        _fn(router, launchpad, "sell(address,uint256,uint256,address)");
        _v2Router(router, dexRouter);
    }

    /// @notice Soom, through its own router: every token trades in one Uniswap v4
    ///         pool from launch, and the router finds it from the token.
    /// @dev `buy` pays the recipient in word 2, which must be the wallet or the
    ///      router, and refunds its caller. `sell` pulls from its caller, the
    ///      router, and pays the recipient in word 3, which must be the router.
    ///      `sellWithPermit` stays off: the router holds no permit to give.
    function registerSoom(LeviosaLaunchRouter router, address soomRouter) internal {
        router.setVenue(soomRouter, true);
        _fn(router, soomRouter, "buy(address,uint256,address,uint256)", 2);
        _fn(router, soomRouter, "sell(address,uint256,uint256,address,uint256)", 3);
    }

    /// @dev `refundETH` returns what a thin pool left unspent, to its caller.
    function _v3Router(LeviosaLaunchRouter router, address venue, string memory swap) private {
        router.setVenue(venue, true);
        _fn(router, venue, swap, 3);
        _fn(router, venue, "multicall(bytes[])");
        _fn(router, venue, "refundETH()");
    }

    function _v2Router(LeviosaLaunchRouter router, address venue) private {
        router.setVenue(venue, true);
        _fn(router, venue, V2_BUY, 2);
        _fn(router, venue, "swapExactTokensForETH(uint256,uint256,address[],address,uint256)", 3);
    }

    function _fn(LeviosaLaunchRouter router, address venue, string memory signature) private {
        _fn(router, venue, signature, router.NO_RECIPIENT());
    }

    function _fn(LeviosaLaunchRouter router, address venue, string memory signature, uint8 recipientWord) private {
        router.setVenueFn(venue, bytes4(keccak256(bytes(signature))), true, recipientWord);
    }
}
