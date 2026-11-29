// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";

/// @dev Gama.win's own types, from the ABIs its web app ships.
struct GamaPoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct GamaHop {
    address launch;
    GamaPoolKey pool;
    address manager;
}

struct GamaTradeRequest {
    address input;
    address output;
    uint128 amount;
    uint128 minimum;
    uint48 deadline;
    GamaHop[] hops;
}

interface IGamaTradeRouter {
    function trade(GamaTradeRequest calldata request) external payable returns (uint256 spent, uint256 received);
    function tradeFor(GamaTradeRequest calldata request, address buyer)
        external
        payable
        returns (uint256 spent, uint256 received);
}

interface IGamaLaunchFactory {
    struct Launch {
        address curve;
        address quote;
        address creator;
        uint8 phase;
        bool rewardMode;
        uint128 pendingQuote;
        uint128 pendingTokens;
        uint256 positionId;
        GamaPoolKey key;
        bytes32 commitment;
    }

    function launch(address token) external view returns (Launch memory);
}

interface IGamaPoolManager {
    function poolState(bytes32 id) external view returns (uint160 price, int24 tick, uint24 fee, uint128 liquidity);
}

/// @dev Takes whatever it is sent and answers every call with zeros.
contract EvilManager {
    fallback(bytes calldata) external payable returns (bytes memory) {
        return abi.encode(uint256(0), uint256(0));
    }

    receive() external payable {}
}

/// @notice Gama.win through the router that is live today, on a GIWA Sepolia
///         fork, registered exactly as `AddGamaWin.s.sol` broadcasts. Gama.win
///         redeployed its whole stack on 2026-11-13 with the same interfaces, so
///         each stack is one subclass of these tests.
/// @dev Skipped unless forked. Run as `LaunchVenues.fork.t.sol` describes.
abstract contract GamaWinForkBase is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant ETH_IN = 0.001 ether;
    uint8 constant CURVE = 1;
    uint8 constant POOL = 5;

    LeviosaLaunchRouter constant ROUTER = LeviosaLaunchRouter(payable(0x1bca49D0bf659042bBc7Cd708910bf1BF6261482));
    IGamaLaunchFactory immutable FACTORY;
    address immutable TRADE_ROUTER;
    IGamaPoolManager immutable POOL_MANAGER;
    address constant TRADER = address(0x7AD3);
    address constant ATTACKER = address(0xBAD1);

    /// @dev A token on its curve, and one graduated to its pool.
    address immutable CURVE_TOKEN;
    address immutable POOL_TOKEN;

    uint256 deadline;

    constructor(address factory, address tradeRouter, address poolManager, address curveToken, address poolToken) {
        FACTORY = IGamaLaunchFactory(factory);
        TRADE_ROUTER = tradeRouter;
        POOL_MANAGER = IGamaPoolManager(poolManager);
        CURVE_TOKEN = curveToken;
        POOL_TOKEN = poolToken;
    }

    modifier forked() {
        if (block.chainid != GIWA_SEPOLIA) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (block.chainid != GIWA_SEPOLIA) return;
        deadline = block.timestamp + 1 hours;
        vm.deal(TRADER, 100 ether);
        vm.startPrank(ROUTER.owner());
        LaunchVenueFns.registerGamaWin(ROUTER, TRADE_ROUTER);
        vm.stopPrank();
    }

    // --- helpers -----------------------------------------------------------

    function _hops(address token) internal pure returns (GamaHop[] memory hops) {
        hops = new GamaHop[](1);
        hops[0].launch = token;
    }

    function _trade(address input, address output, address token, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(
            IGamaTradeRouter.trade,
            (GamaTradeRequest(input, output, uint128(amount), 1, uint48(deadline), _hops(token)))
        );
    }

    function _net(uint256 ethIn) internal view returns (uint256) {
        return ethIn - (ethIn * ROUTER.buyFeeBps()) / 10_000;
    }

    function _order(address token, bytes memory data)
        internal
        view
        returns (LeviosaLaunchRouter.BuyOrder memory)
    {
        return LeviosaLaunchRouter.BuyOrder({
            venue: TRADE_ROUTER,
            curveFactory: address(0),
            token: token,
            minTokensOut: 1,
            maxFeeBps: ROUTER.buyFeeBps(),
            deadline: deadline,
            data: data
        });
    }

    function _buy(string memory label, address token, uint256 ethIn) internal returns (uint256 tokensOut) {
        LeviosaLaunchRouter.BuyOrder memory order = _order(token, _trade(address(0), token, token, _net(ethIn)));
        uint256 treasuryBefore = ROUTER.treasury().balance;
        uint256 ethBefore = TRADER.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(TRADER);
        vm.prank(TRADER);
        (tokensOut,) = ROUTER.buy{value: ethIn}(order);
        console2.log(label, "bought", tokensOut);
        assertEq(IERC20(token).balanceOf(TRADER) - balanceBefore, tokensOut, "tokens");
        assertEq(ROUTER.treasury().balance - treasuryBefore, (ethIn * ROUTER.buyFeeBps()) / 10_000, "fee");
        assertEq(ethBefore - TRADER.balance, ethIn, "spent");
        _assertNothingHeld(token);
    }

    function _sell(string memory label, address token, uint256 amount) internal returns (uint256 ethOut) {
        uint256 ethBefore = TRADER.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(TRADER);
        vm.startPrank(TRADER);
        IERC20(token).approve(address(ROUTER), amount);
        (ethOut,) = ROUTER.sell(_sale(token, amount, _trade(token, address(0), token, amount)));
        vm.stopPrank();
        console2.log(label, "sold for wei", ethOut);
        assertGt(ethOut, 0, "no ETH back");
        assertEq(TRADER.balance - ethBefore, ethOut, "paid");
        assertEq(balanceBefore - IERC20(token).balanceOf(TRADER), amount, "tokens left");
        assertEq(IERC20(token).allowance(address(ROUTER), TRADE_ROUTER), 0, "venue kept an allowance");
        _assertNothingHeld(token);
    }

    function _sale(address token, uint256 amount, bytes memory data)
        internal
        view
        returns (LeviosaLaunchRouter.SellOrder memory)
    {
        return LeviosaLaunchRouter.SellOrder({
            venue: TRADE_ROUTER,
            curveFactory: address(0),
            token: token,
            amount: amount,
            minEthOut: 1,
            maxFeeBps: ROUTER.sellFeeBps(),
            deadline: deadline,
            data: data
        });
    }

    function _assertNothingHeld(address token) internal view {
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
        assertEq(TRADE_ROUTER.balance, 0, "trade router kept ETH");
        assertEq(IERC20(token).balanceOf(TRADE_ROUTER), 0, "trade router kept tokens");
    }

    function _poolId(address token) internal view returns (bytes32) {
        return keccak256(abi.encode(FACTORY.launch(token).key));
    }

    /// @dev The fee a small pool buy paid, in bps, from the pool's reserves before it.
    ///      Exact for any liquidity shape while the buy stays inside one tick.
    function _poolBuyFeeBps(address token) internal returns (uint256) {
        (uint160 sqrtPrice,,, uint128 liquidity) = POOL_MANAGER.poolState(_poolId(token));
        uint256 ethReserve = (uint256(liquidity) << 96) / sqrtPrice;
        uint256 tokenReserve = (uint256(liquidity) * sqrtPrice) >> 96;
        uint256 out = _buy("pool fee probe", token, ETH_IN);
        // out = tokenReserve * a / (ethReserve + a), so `a` is what reached the pool.
        uint256 reached = (out * ethReserve) / (tokenReserve - out);
        return 10_000 - (reached * 10_000) / _net(ETH_IN);
    }

    // --- routes ------------------------------------------------------------

    function test_curveRoundTrip() public forked {
        assertEq(FACTORY.launch(CURVE_TOKEN).phase, CURVE, "not on its curve");
        uint256 bought = _buy("gama.win curve", CURVE_TOKEN, ETH_IN);
        _sell("gama.win curve", CURVE_TOKEN, bought);
    }

    function test_graduatedPoolRoundTrip() public forked {
        assertEq(FACTORY.launch(POOL_TOKEN).phase, POOL, "not graduated");
        uint256 bought = _buy("gama.win pool", POOL_TOKEN, ETH_IN);
        _sell("gama.win pool", POOL_TOKEN, bought);
    }

    /// @dev A curve caps one buy at 2% of the supply, and refuses rather than
    ///      fills part of a bigger one. Nothing is spent.
    function test_curveRefusesABuyOverItsLimit() public forked {
        LeviosaLaunchRouter.BuyOrder memory order =
            _order(CURVE_TOKEN, _trade(address(0), CURVE_TOKEN, CURVE_TOKEN, _net(1 ether)));
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueCallFailed.selector, abi.encodeWithSignature("BuyLimitExceeded()")
            )
        );
        vm.prank(TRADER);
        ROUTER.buy{value: 1 ether}(order);
    }

    // --- attacks -----------------------------------------------------------

    /// @dev `trade` pays its caller, so the one lever left is the route: a hop
    ///      through a contract of the attacker's must not be paid.
    function test_attack_aForeignManagerIsNeverPaid() public forked {
        EvilManager evil = new EvilManager();
        GamaPoolKey memory key = FACTORY.launch(POOL_TOKEN).key;
        GamaPoolKey memory none;

        _expectRouteRefused(GamaHop({launch: POOL_TOKEN, pool: none, manager: address(evil)}));
        _expectRouteRefused(GamaHop({launch: address(0), pool: key, manager: address(evil)}));
        key.hooks = address(evil);
        _expectRouteRefused(GamaHop({launch: address(0), pool: key, manager: address(POOL_MANAGER)}));
        assertEq(address(evil).balance, 0, "attacker paid");
    }

    function _expectRouteRefused(GamaHop memory hop) internal {
        GamaHop[] memory hops = new GamaHop[](1);
        hops[0] = hop;
        bytes memory data = abi.encodeCall(
            IGamaTradeRouter.trade,
            (GamaTradeRequest(address(0), POOL_TOKEN, uint128(_net(ETH_IN)), 1, uint48(deadline), hops))
        );
        LeviosaLaunchRouter.BuyOrder memory order = _order(POOL_TOKEN, data);
        order.minTokensOut = 0;
        uint256 ethBefore = TRADER.balance;
        vm.prank(TRADER);
        vm.expectPartialRevert(LeviosaLaunchRouter.VenueCallFailed.selector);
        ROUTER.buy{value: ETH_IN}(order);
        assertEq(TRADER.balance, ethBefore, "trader charged");
    }

    function test_attack_tradeForIsNotForwarded() public forked {
        bytes memory data = abi.encodeCall(
            IGamaTradeRouter.tradeFor,
            (GamaTradeRequest(address(0), POOL_TOKEN, uint128(_net(ETH_IN)), 1, uint48(deadline), _hops(POOL_TOKEN)), ATTACKER)
        );
        LeviosaLaunchRouter.BuyOrder memory order = _order(POOL_TOKEN, data);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, TRADE_ROUTER, IGamaTradeRouter.tradeFor.selector
            )
        );
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(order);
    }
}

/// @notice The first stack, as integrated on 2026-11-12. Its tokens carry the
///         measured creator taxes, and one is priced in GAMA. Fork at 41113900.
contract GamaWinForkTest is GamaWinForkBase {
    /// @dev Priced in the GAMA token, not ETH.
    address constant GAMA_QUOTED_TOKEN = 0xe5c2E0B6Ec754E8Eb89F8fF71b890B632A9e6100;

    constructor()
        GamaWinForkBase(
            0x52E557675914EB5A606419c6AC61B9Ead38aCA0B,
            0xB950d6DFa64B8AA692E02a97e7ffBce619D17362,
            0x904a9bC378dA34c951294eeF6d911274fc81Ad1E,
            // On its curve, with a 2% creator tax on every trade.
            0x9ba6e05c29ee75aAFFf59699440663d8b23b9100,
            0xD0cee23a1F8f256D6E3A43b3aD41A8a781E39100
        )
    {}

    /// @dev The pool's 1% LP fee and Gama.win's own 1% pool fee: this token has no creator tax.
    function test_graduatedPoolFee() public forked {
        uint256 feeBps = _poolBuyFeeBps(POOL_TOKEN);
        console2.log("untaxed pool fee bps", feeBps);
        assertApproxEqAbs(feeBps, 200, 2, "pool fee");
    }

    /// @dev The buy that fills the curve takes what it needs and refunds the rest;
    ///      the token then trades in its pool, where its creator tax still applies.
    function test_buyingOutTheCurveGraduatesIt() public forked {
        uint256 ethIn = 0.09 ether;
        uint256 refunded;
        for (uint256 i; i < 200 && FACTORY.launch(CURVE_TOKEN).phase == CURVE; i++) {
            LeviosaLaunchRouter.BuyOrder memory order =
                _order(CURVE_TOKEN, _trade(address(0), CURVE_TOKEN, CURVE_TOKEN, _net(ethIn)));
            uint256 ethBefore = TRADER.balance;
            vm.prank(TRADER);
            ROUTER.buy{value: ethIn}(order);
            refunded = ethIn - (ethBefore - TRADER.balance);
        }
        assertEq(FACTORY.launch(CURVE_TOKEN).phase, POOL, "did not graduate");
        console2.log("refunded by the graduating buy", refunded);
        assertGt(refunded, 0, "no refund");
        _assertNothingHeld(CURVE_TOKEN);

        // 2% to the pool and Gama.win, compounded with the 2% creator tax.
        uint256 feeBps = _poolBuyFeeBps(CURVE_TOKEN);
        console2.log("taxed pool fee bps", feeBps);
        assertApproxEqAbs(feeBps, 398, 3, "taxed pool fee");
        uint256 bought = IERC20(CURVE_TOKEN).balanceOf(TRADER);
        _sell("after graduation", CURVE_TOKEN, bought);
    }

    /// @dev Priced in GAMA: a route from ETH does not reach it.
    function test_gamaQuotedTokenIsRefused() public forked {
        LeviosaLaunchRouter.BuyOrder memory order =
            _order(GAMA_QUOTED_TOKEN, _trade(address(0), GAMA_QUOTED_TOKEN, GAMA_QUOTED_TOKEN, _net(ETH_IN)));
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaLaunchRouter.VenueCallFailed.selector, abi.encodeWithSignature("InvalidRoute()"))
        );
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(order);
    }
}

/// @notice The stack Gama.win runs since 2026-11-13. Fork at 41580000 or later.
contract GamaWinV2ForkTest is GamaWinForkBase {
    constructor()
        GamaWinForkBase(
            0x01f7c44672fDB4c72B7489bc3f3b94Baf8c2053A,
            0x1Ac030450B19C1B486934a4e694ba380C71373ca,
            0xf0b44374641bcF1d46169A4003cEa5Eb60E87103,
            0x52699672199f08B09A3d17204A4dBa628ad10100,
            0x7998426Da4Bb63b1Dd5EF169C6af31E403579100
        )
    {}
}
