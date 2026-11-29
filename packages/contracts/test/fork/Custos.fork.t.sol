// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";

/// @dev Custos's own interface, from the ABI its web app ships. Unverified on the
///      explorer; the runtime there matches the app's artifact byte for byte.
interface ICustos {
    struct Launch {
        address creator;
        address token;
        string name;
        string symbol;
        string metadataURI;
        uint256 totalSupply;
        uint256 tokenReserve;
        uint256 quoteReserve;
        uint256 raised;
        uint64 startAt;
        uint64 endAt;
        bool curated;
        bool finalized;
    }

    function buy(uint256 id, uint256 minOut) external payable returns (uint256);
    function sell(uint256 id, uint256 amount, uint256 minOut, uint256 deadline) external returns (uint256);
    function quoteFor(uint256 id, uint256 ethIn) external view returns (uint256);
    function quoteSell(uint256 id, uint256 tokensIn) external view returns (uint256);
    function getLaunch(uint256 id) external view returns (Launch memory);
}

/// @notice Custos through the router that is live today, on a GIWA Sepolia fork,
///         registered exactly as `AddCustos.s.sol` broadcasts.
/// @dev Skipped unless forked. Run as `LaunchVenues.fork.t.sol` describes.
contract CustosForkTest is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant ETH_IN = 0.001 ether;

    LeviosaLaunchRouter constant ROUTER = LeviosaLaunchRouter(payable(0x1bca49D0bf659042bBc7Cd708910bf1BF6261482));
    ICustos constant CUSTOS = ICustos(0x61Ce8427cFC9947dAe0eBc84E367d6e666f90285);
    address constant TRADER = address(0x7AD3);

    /// @dev Launch 19, the deepest curve: most of its supply sold.
    uint256 constant ADV_ID = 19;
    address constant ADV = 0x5EdDFe484dB5583A9e6BAa02B6D872567d9a7D44;
    uint256 constant STORY_ID = 10;
    address constant STORY = 0x43CECE3513404Ff0247AFc23407701cD7Dd8386C;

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
        deadline = block.timestamp + 1 hours;
        vm.deal(TRADER, 1 ether);
        vm.startPrank(ROUTER.owner());
        LaunchVenueFns.registerCustos(ROUTER, address(CUSTOS));
        vm.stopPrank();
    }

    function _order(address token, bytes memory data) private view returns (LeviosaLaunchRouter.BuyOrder memory) {
        return LeviosaLaunchRouter.BuyOrder({
            venue: address(CUSTOS),
            curveFactory: address(0),
            token: token,
            minTokensOut: 1,
            maxFeeBps: ROUTER.buyFeeBps(),
            deadline: deadline,
            data: data
        });
    }

    function _sale(address token, uint256 amount, bytes memory data)
        private
        view
        returns (LeviosaLaunchRouter.SellOrder memory)
    {
        return LeviosaLaunchRouter.SellOrder({
            venue: address(CUSTOS),
            curveFactory: address(0),
            token: token,
            amount: amount,
            minEthOut: 1,
            maxFeeBps: ROUTER.sellFeeBps(),
            deadline: deadline,
            data: data
        });
    }

    function _buy(uint256 id, address token, uint256 ethIn) private returns (uint256 tokensOut) {
        uint256 net = ethIn - (ethIn * ROUTER.buyFeeBps()) / 10_000;
        uint256 quoted = CUSTOS.quoteFor(id, net);
        LeviosaLaunchRouter.BuyOrder memory order = _order(token, abi.encodeCall(ICustos.buy, (id, 1)));
        uint256 ethBefore = TRADER.balance;
        vm.prank(TRADER);
        (tokensOut,) = ROUTER.buy{value: ethIn}(order);
        console2.log("custos bought", tokensOut);
        // No fee on the curve: the quote is the fill, to the unit.
        assertEq(tokensOut, quoted, "quote");
        assertEq(IERC20(token).balanceOf(TRADER), tokensOut, "tokens");
        assertEq(ethBefore - TRADER.balance, ethIn, "spent");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
    }

    function test_roundTrip() public forked {
        assertEq(CUSTOS.getLaunch(ADV_ID).token, ADV, "launch 19 is ADV");
        uint256 bought = _buy(ADV_ID, ADV, ETH_IN);

        uint256 gross = CUSTOS.quoteSell(ADV_ID, bought);
        LeviosaLaunchRouter.SellOrder memory order =
            _sale(ADV, bought, abi.encodeCall(ICustos.sell, (ADV_ID, bought, 1, deadline)));
        uint256 ethBefore = TRADER.balance;
        vm.startPrank(TRADER);
        IERC20(ADV).approve(address(ROUTER), bought);
        (uint256 ethOut, uint256 fee) = ROUTER.sell(order);
        vm.stopPrank();
        console2.log("custos sold for wei", ethOut);
        assertEq(ethOut + fee, gross, "proceeds");
        assertEq(fee, (gross * ROUTER.sellFeeBps()) / 10_000, "fee");
        assertEq(TRADER.balance - ethBefore, ethOut, "paid");
        assertEq(IERC20(ADV).balanceOf(TRADER), 0, "tokens left");
        assertEq(IERC20(ADV).allowance(address(ROUTER), address(CUSTOS)), 0, "venue kept an allowance");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
    }

    /// @dev A sale that names less than it pulled gets the rest back.
    function test_aShortSaleReturnsTheRest() public forked {
        uint256 bought = _buy(ADV_ID, ADV, ETH_IN);
        uint256 half = bought / 2;
        LeviosaLaunchRouter.SellOrder memory order =
            _sale(ADV, bought, abi.encodeCall(ICustos.sell, (ADV_ID, half, 1, deadline)));
        vm.startPrank(TRADER);
        IERC20(ADV).approve(address(ROUTER), bought);
        ROUTER.sell(order);
        vm.stopPrank();
        assertEq(IERC20(ADV).balanceOf(TRADER), bought - half, "unsold half");
        assertEq(IERC20(ADV).balanceOf(address(ROUTER)), 0, "router kept tokens");
    }

    // --- attacks -----------------------------------------------------------

    /// @dev The launch id is in the calldata, the token in the order: buying
    ///      another launch's token delivers nothing the order asked for, and reverts.
    function test_attack_anotherLaunchIdBuysNothingForTheOrder() public forked {
        LeviosaLaunchRouter.BuyOrder memory order = _order(ADV, abi.encodeCall(ICustos.buy, (STORY_ID, 1)));
        uint256 ethBefore = TRADER.balance;
        vm.prank(TRADER);
        vm.expectPartialRevert(LeviosaLaunchRouter.InsufficientTokensOut.selector);
        ROUTER.buy{value: ETH_IN}(order);
        assertEq(TRADER.balance, ethBefore, "trader charged");
        assertEq(IERC20(STORY).balanceOf(address(ROUTER)), 0, "router kept the other token");
    }
}
