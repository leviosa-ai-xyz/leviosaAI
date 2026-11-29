// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";
import {AddVorda} from "../../script/AddVorda.s.sol";

/// @dev Vorda's own interface, from its verified source on the explorer.
interface IVorda {
    struct Curve {
        address creator;
        uint16 creatorFeeBps;
        bool graduated;
        bool migrated;
        uint64 createdAt;
        address adapter;
        uint256 virtualEth;
        uint256 virtualToken;
        uint256 realEth;
        uint256 tokensSold;
    }

    function buy(address token, uint256 minTokensOut, address referrer) external payable returns (uint256);
    function sell(address token, uint256 tokenAmount, uint256 minEthOut, address referrer) external returns (uint256);
    function quoteBuy(address token, uint256 grossIn)
        external
        view
        returns (uint256 tokensOut, uint256 fee, uint256 refund);
    function quoteSell(address token, uint256 tokenAmount) external view returns (uint256 ethOut, uint256 fee);
    function getCurve(address token) external view returns (Curve memory);
    function status(address token) external view returns (uint8);
    function platformFeeBps() external view returns (uint256);
    function referralAccrued(address referrer) external view returns (uint256);
    function claimReferralFees() external;
    function createToken(
        string calldata name,
        string calldata symbol,
        string calldata uri,
        uint16 creatorFeeBps,
        uint256 minTokensOut,
        address referrer
    ) external payable returns (address);
}

interface IVordaReferral {
    function hasTraded(address user) external view returns (bool);
    function refOf(address user) external view returns (address referrer, uint64 boundAt);
}

interface IVordaRouter {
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
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
}

/// @notice Vorda through the router that is live today, on a GIWA Sepolia fork,
///         registered exactly as `AddVorda.s.sol` broadcasts.
/// @dev Skipped unless forked. Run as `LaunchVenues.fork.t.sol` describes. The
///      curves move between blocks, so pin a recent one.
contract VordaForkTest is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant ETH_IN = 0.001 ether;
    uint256 constant CURVE_SUPPLY = 800_000_000 ether;
    uint8 constant GRADUATED = 3;

    LeviosaLaunchRouter constant ROUTER = LeviosaLaunchRouter(payable(0x1bca49D0bf659042bBc7Cd708910bf1BF6261482));
    IVorda constant VORDA = IVorda(0xb36ee0ACEAe9685c3fCe5e6cB9e05D385f7bd5fB);
    IVordaRouter constant DEX = IVordaRouter(0xA13a8ab1523b175f8Ac5e618d831bDfA0eabb089);
    IVordaReferral constant REFERRAL = IVordaReferral(0x45e9444550091cE84DDDa257e435f402e751Fddf);
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant TRADER = address(0x7AD3);
    address constant ATTACKER = address(0xBAD);

    /// @dev On the curve: NTRN with a 1% creator fee, and one whose creator takes 3.5%.
    address constant NTRN = 0xbeDa6db0D238dDbB92bF25f2E10691b08b212cE8;
    address constant STEEP = 0xB12C69c31E304DaB4F9FFE1542552257d2c90D8B;
    /// @dev The fullest curve: about 0.68 ETH short of graduating.
    address constant NEAR_FULL = 0xe80975d85311DA74c16BF6daba56a2a82aa2c180;
    /// @dev Graduated into Vorda's V2 fork, LP burned.
    address constant GRADUATED_TOKEN = 0xD9838c725f9850fF43bfA06ccc7203217A8472Ea;
    address constant GRADUATED_PAIR = 0xA1Ae0EEF79bdb312bC84ed5A315904bf4A7A16A2;

    uint256 deadline;
    address treasury;
    /// @dev Read once, so building an order makes no call that would use up a prank.
    uint16 buyFeeBps;
    uint16 sellFeeBps;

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
        treasury = ROUTER.treasury();
        buyFeeBps = ROUTER.buyFeeBps();
        sellFeeBps = ROUTER.sellFeeBps();
        vm.deal(TRADER, 5 ether);
        vm.deal(ATTACKER, 1 ether);
        vm.startPrank(ROUTER.owner());
        LaunchVenueFns.registerVorda(ROUTER, address(VORDA), address(DEX));
        vm.stopPrank();
    }

    function _order(address venue, address token, bytes memory data)
        private
        view
        returns (LeviosaLaunchRouter.BuyOrder memory)
    {
        return LeviosaLaunchRouter.BuyOrder({
            venue: venue,
            curveFactory: address(0),
            token: token,
            minTokensOut: 1,
            maxFeeBps: buyFeeBps,
            deadline: deadline,
            data: data
        });
    }

    function _sale(address venue, address token, uint256 amount, bytes memory data)
        private
        view
        returns (LeviosaLaunchRouter.SellOrder memory)
    {
        return LeviosaLaunchRouter.SellOrder({
            venue: venue,
            curveFactory: address(0),
            token: token,
            amount: amount,
            minEthOut: 1,
            maxFeeBps: sellFeeBps,
            deadline: deadline,
            data: data
        });
    }

    function _curveBuy(address token, uint256 ethIn) private returns (uint256 tokensOut) {
        (uint256 fee, uint256 net) = ROUTER.quoteBuyFee(ethIn);
        (uint256 quoted, uint256 venueFee, uint256 refund) = VORDA.quoteBuy(token, net);
        assertEq(refund, 0, "order graduates the curve");
        uint256 ethBefore = TRADER.balance;
        uint256 treasuryBefore = treasury.balance;

        vm.prank(TRADER);
        (tokensOut,) =
            ROUTER.buy{value: ethIn}(_order(address(VORDA), token, abi.encodeCall(IVorda.buy, (token, 1, address(0)))));
        console2.log("vorda curve bought", tokensOut);
        console2.log("  vorda buy fee bps", (venueFee * 10_000) / net);
        assertEq(tokensOut, quoted, "quote");
        assertEq(IERC20(token).balanceOf(TRADER), tokensOut, "tokens");
        assertEq(ethBefore - TRADER.balance, ethIn, "spent");
        assertEq(treasury.balance - treasuryBefore, fee, "router fee");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
    }

    function _curveSell(address token, uint256 amount) private returns (uint256 ethOut) {
        (uint256 quoted, uint256 venueFee) = VORDA.quoteSell(token, amount);
        uint256 ethBefore = TRADER.balance;
        vm.startPrank(TRADER);
        IERC20(token).approve(address(ROUTER), amount);
        uint256 fee;
        (ethOut, fee) = ROUTER.sell(
            _sale(address(VORDA), token, amount, abi.encodeCall(IVorda.sell, (token, amount, 1, address(0))))
        );
        vm.stopPrank();
        console2.log("vorda curve sold for wei", ethOut);
        console2.log("  vorda sell fee bps", (venueFee * 10_000) / (quoted + venueFee));
        assertEq(ethOut + fee, quoted, "proceeds");
        assertEq(fee, (quoted * sellFeeBps) / 10_000, "router fee");
        assertEq(TRADER.balance - ethBefore, ethOut, "paid");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
    }

    function _curveRoundTrip(address token) private {
        IVorda.Curve memory curve = VORDA.getCurve(token);
        assertEq(VORDA.status(token), 1, "not on its curve");
        console2.log("vorda platform fee bps", VORDA.platformFeeBps());
        console2.log("vorda creator fee bps", curve.creatorFeeBps);

        uint256 bought = _curveBuy(token, ETH_IN);
        uint256 ethOut = _curveSell(token, bought);
        assertEq(IERC20(token).balanceOf(TRADER), 0, "tokens left");
        // Vorda's tokens let their launchpad pull without an approval, so this reads
        // as unlimited whatever the router reset. `sell` pulls only from its caller.
        assertEq(IERC20(token).allowance(address(ROUTER), address(VORDA)), type(uint256).max);
        console2.log("  round trip kept bps", (ethOut * 10_000) / ETH_IN);
    }

    function test_curveRoundTrip() public forked {
        _curveRoundTrip(NTRN);
    }

    function test_curveRoundTripWithAHighCreatorFee() public forked {
        assertEq(VORDA.getCurve(STEEP).creatorFeeBps, 350);
        _curveRoundTrip(STEEP);
    }

    /// @dev A sale that names less than it pulled gets the rest back.
    function test_aShortSaleReturnsTheRest() public forked {
        uint256 bought = _curveBuy(NTRN, ETH_IN);
        uint256 half = bought / 2;
        vm.startPrank(TRADER);
        IERC20(NTRN).approve(address(ROUTER), bought);
        ROUTER.sell(_sale(address(VORDA), NTRN, bought, abi.encodeCall(IVorda.sell, (NTRN, half, 1, address(0)))));
        vm.stopPrank();
        assertEq(IERC20(NTRN).balanceOf(TRADER), bought - half, "unsold half");
        assertEq(IERC20(NTRN).balanceOf(address(ROUTER)), 0, "router kept tokens");
    }

    function _path(address from, address to) private pure returns (address[] memory path) {
        path = new address[](2);
        path[0] = from;
        path[1] = to;
    }

    function _poolBuy(address token, uint256 ethIn) private returns (uint256 bought) {
        (uint256 fee, uint256 net) = ROUTER.quoteBuyFee(ethIn);
        address[] memory path = _path(WETH, token);
        uint256 quoted = DEX.getAmountsOut(net, path)[1];
        vm.prank(TRADER);
        uint256 paid;
        (bought, paid) = ROUTER.buy{value: ethIn}(
            _order(address(DEX), token, abi.encodeCall(IVordaRouter.swapExactETHForTokens, (1, path, TRADER, deadline)))
        );
        console2.log("vorda pool bought", bought);
        assertEq(bought, quoted, "quote");
        assertEq(paid, fee, "router fee");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
    }

    function _poolSell(address token, uint256 amount) private {
        address[] memory path = _path(token, WETH);
        uint256 gross = DEX.getAmountsOut(amount, path)[1];
        uint256 ethBefore = TRADER.balance;
        uint256 held = IERC20(token).balanceOf(TRADER);
        vm.startPrank(TRADER);
        IERC20(token).approve(address(ROUTER), amount);
        (uint256 ethOut, uint256 fee) = ROUTER.sell(
            _sale(
                address(DEX),
                token,
                amount,
                abi.encodeCall(IVordaRouter.swapExactTokensForETH, (amount, 1, path, address(ROUTER), deadline))
            )
        );
        vm.stopPrank();
        console2.log("vorda pool sold for wei", ethOut);
        assertEq(ethOut + fee, gross, "proceeds");
        assertEq(TRADER.balance - ethBefore, ethOut, "paid");
        assertEq(IERC20(token).balanceOf(TRADER), held - amount, "tokens left");
        assertEq(IERC20(token).allowance(address(ROUTER), address(DEX)), 0, "venue kept an allowance");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(WETH).balanceOf(address(ROUTER)), 0, "router kept WETH");
    }

    function test_graduatedPoolRoundTrip() public forked {
        assertEq(VORDA.status(GRADUATED_TOKEN), GRADUATED);
        uint256 bought = _poolBuy(GRADUATED_TOKEN, ETH_IN);
        _poolSell(GRADUATED_TOKEN, bought / 2);
    }

    /// @dev Once graduated, the curve refuses the token: the market reader sends it to the pool.
    function test_aGraduatedTokenNoLongerTradesOnTheCurve() public forked {
        vm.prank(TRADER);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueCallFailed.selector, abi.encodeWithSignature("AlreadyGraduated()")
            )
        );
        ROUTER.buy{value: ETH_IN}(
            _order(address(VORDA), GRADUATED_TOKEN, abi.encodeCall(IVorda.buy, (GRADUATED_TOKEN, 1, address(0))))
        );
    }

    /// @dev A buy bigger than what is left on the curve graduates the token inside
    ///      the trade. Vorda refunds the rest to its caller, the router, which
    ///      passes it on in the same call; the router's fee stays on the whole order.
    function test_aBuyThatGraduatesRefundsTheRestToTheTrader() public forked {
        IVorda.Curve memory curve = VORDA.getCurve(NEAR_FULL);
        uint256 ethIn = 1 ether;
        (uint256 fee, uint256 net) = ROUTER.quoteBuyFee(ethIn);
        (uint256 quoted, uint256 venueFee, uint256 refund) = VORDA.quoteBuy(NEAR_FULL, net);
        assertGt(refund, 0, "order too small to graduate");
        assertEq(quoted, CURVE_SUPPLY - curve.tokensSold, "rest of the curve");
        uint256 ethBefore = TRADER.balance;
        uint256 treasuryBefore = treasury.balance;

        vm.expectEmit(address(ROUTER));
        emit LeviosaLaunchRouter.Bought(TRADER, NEAR_FULL, address(VORDA), ethIn - refund, fee, quoted);
        vm.prank(TRADER);
        (uint256 tokensOut, uint256 paid) = ROUTER.buy{value: ethIn}(
            _order(address(VORDA), NEAR_FULL, abi.encodeCall(IVorda.buy, (NEAR_FULL, 1, address(0))))
        );

        console2.log("vorda graduating buy refund", refund);
        console2.log("  vorda fee on it", venueFee);
        assertEq(VORDA.status(NEAR_FULL), GRADUATED, "not moved to its pool");
        assertEq(tokensOut, quoted, "tokens");
        assertEq(paid, fee, "fee");
        assertEq(ethBefore - TRADER.balance, ethIn - refund, "refund missed the trader");
        assertEq(treasury.balance - treasuryBefore, fee, "router fee");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(NEAR_FULL).balanceOf(address(ROUTER)), 0, "router kept tokens");

        // The pool it opened trades at once, through the listed V2 router.
        _poolSell(NEAR_FULL, _poolBuy(NEAR_FULL, ETH_IN));
    }

    // --- attacks -----------------------------------------------------------

    /// @dev The token is in the calldata and in the order: buying another token
    ///      delivers nothing the order asked for, and reverts.
    function test_attack_anotherTokenBuysNothingForTheOrder() public forked {
        uint256 ethBefore = TRADER.balance;
        vm.prank(TRADER);
        vm.expectPartialRevert(LeviosaLaunchRouter.InsufficientTokensOut.selector);
        ROUTER.buy{value: ETH_IN}(_order(address(VORDA), NTRN, abi.encodeCall(IVorda.buy, (STEEP, 1, address(0)))));
        assertEq(TRADER.balance, ethBefore, "trader charged");
        assertEq(IERC20(STEEP).balanceOf(address(ROUTER)), 0, "router kept the other token");
    }

    /// @dev The router is one Vorda trader for every wallet, and Vorda binds a
    ///      trader to the first referrer named, for good. Whoever names one first
    ///      takes the referral share, Vorda's own, of every later wallet's trade.
    ///      Fills are untouched. This is why `AddVorda.s.sol` trades first.
    function test_attack_aReferrerNamedFirstIsPaidFromLaterTrades() public forked {
        vm.skip(REFERRAL.hasTraded(address(ROUTER)));
        vm.prank(ATTACKER);
        ROUTER.buy{value: ETH_IN}(_order(address(VORDA), NTRN, abi.encodeCall(IVorda.buy, (NTRN, 1, ATTACKER))));
        (address bound,) = REFERRAL.refOf(address(ROUTER));
        assertEq(bound, ATTACKER, "router not bound");

        uint256 accrued = VORDA.referralAccrued(ATTACKER);
        // A wallet's order names nobody, and still fills exactly as quoted.
        _curveBuy(NTRN, ETH_IN);
        assertGt(VORDA.referralAccrued(ATTACKER), accrued, "referrer not paid");
    }

    /// @dev What `AddVorda.s.sol` does: a first trade naming no referrer marks the
    ///      router as traded, and a referrer named afterwards gets nothing.
    function test_attack_aFirstTradeNamingNobodyClosesTheReferrerGame() public forked {
        vm.deal(ROUTER.owner(), 1 ether);
        vm.prank(ROUTER.owner());
        ROUTER.buy{value: 0.0001 ether}(_order(address(VORDA), NTRN, abi.encodeCall(IVorda.buy, (NTRN, 1, address(0)))));
        assertTrue(REFERRAL.hasTraded(address(ROUTER)), "router not marked");

        vm.prank(ATTACKER);
        ROUTER.buy{value: ETH_IN}(_order(address(VORDA), NTRN, abi.encodeCall(IVorda.buy, (NTRN, 1, ATTACKER))));
        vm.startPrank(ATTACKER);
        uint256 held = IERC20(NTRN).balanceOf(ATTACKER);
        IERC20(NTRN).approve(address(ROUTER), held);
        ROUTER.sell(_sale(address(VORDA), NTRN, held, abi.encodeCall(IVorda.sell, (NTRN, held, 1, ATTACKER))));
        vm.stopPrank();

        (address bound,) = REFERRAL.refOf(address(ROUTER));
        assertEq(bound, address(0), "router bound");
        assertEq(VORDA.referralAccrued(ATTACKER), 0, "referrer paid");
    }

    /// @dev The script itself, run by a stand-in owner: the router lists Vorda and
    ///      has made its first Vorda trade, bound to no referrer.
    function test_addVordaListsTheVenuesAndTradesFirst() public forked {
        uint256 pk = 0xA11CE;
        address owner = vm.addr(pk);
        // Ownable keeps the owner in slot 0.
        assertEq(address(uint160(uint256(vm.load(address(ROUTER), 0)))), ROUTER.owner());
        vm.store(address(ROUTER), 0, bytes32(uint256(uint160(owner))));
        vm.deal(owner, 1 ether);
        vm.setEnv("PRIVATE_KEY", vm.toString(pk));

        new AddVorda().run();

        assertTrue(ROUTER.venues(address(VORDA)), "launchpad");
        assertTrue(ROUTER.venues(address(DEX)), "dex router");
        assertTrue(REFERRAL.hasTraded(address(ROUTER)), "no first trade");
        (address bound,) = REFERRAL.refOf(address(ROUTER));
        assertEq(bound, address(0), "router bound");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
    }

    /// @dev Anyone can name the router as their own referrer, so Vorda may owe it
    ///      fees. Claiming them through the router would land that ETH mid-trade,
    ///      where it would count as the caller's refund. The call is not listed;
    ///      neither is `createToken`, which would make the router a creator.
    function test_attack_feesVordaOwesTheRouterCannotBeClaimedThroughIt() public forked {
        vm.prank(ATTACKER);
        VORDA.buy{value: ETH_IN}(NTRN, 1, address(ROUTER));
        uint256 owed = VORDA.referralAccrued(address(ROUTER));
        assertGt(owed, 0, "nothing owed");

        bytes memory claim = abi.encodeCall(IVorda.claimReferralFees, ());
        vm.prank(ATTACKER);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(VORDA), IVorda.claimReferralFees.selector
            )
        );
        ROUTER.buy{value: ETH_IN}(_order(address(VORDA), NTRN, claim));

        bytes memory create = abi.encodeCall(IVorda.createToken, ("X", "X", "", 400, 1, address(0)));
        vm.prank(ATTACKER);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(VORDA), IVorda.createToken.selector
            )
        );
        ROUTER.buy{value: ETH_IN}(_order(address(VORDA), NTRN, create));
        assertEq(VORDA.referralAccrued(address(ROUTER)), owed, "claimed");
    }

    /// @dev Listed for trades that pay the wallet or the router, never anyone else.
    function test_attack_poolTradesCannotPayAThirdParty() public forked {
        address[] memory path = _path(WETH, GRADUATED_TOKEN);
        vm.prank(TRADER);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                IVordaRouter.swapExactETHForTokens.selector,
                uint256(uint160(ATTACKER))
            )
        );
        ROUTER.buy{value: ETH_IN}(
            _order(
                address(DEX),
                GRADUATED_TOKEN,
                abi.encodeCall(IVordaRouter.swapExactETHForTokens, (1, path, ATTACKER, deadline))
            )
        );

        deal(GRADUATED_TOKEN, TRADER, 1000e18);
        path = _path(GRADUATED_TOKEN, WETH);
        vm.startPrank(TRADER);
        IERC20(GRADUATED_TOKEN).approve(address(ROUTER), 1000e18);
        // A sale's proceeds must reach the router, which measures the fee and the floor on them.
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                IVordaRouter.swapExactTokensForETH.selector,
                uint256(uint160(ATTACKER))
            )
        );
        ROUTER.sell(
            _sale(
                address(DEX),
                GRADUATED_TOKEN,
                1000e18,
                abi.encodeCall(IVordaRouter.swapExactTokensForETH, (1000e18, 1, path, ATTACKER, deadline))
            )
        );
        vm.stopPrank();
    }
}
