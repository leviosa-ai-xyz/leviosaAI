// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";

interface IGamaTilesLaunchpad {
    function buy(address token, uint256 minTokensOut) external payable returns (uint256);
    function sell(address token, uint256 tokenAmount, uint256 minEthOut) external returns (uint256);
    function curves(address token)
        external
        view
        returns (address creator, uint256 virtualEth, uint256 virtualToken, uint256 realEth, uint256 realToken, bool graduated);
}

interface IGamaV2Router {
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory);
    function swapExactTokensForETHSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
}

/// @notice GAMA's newer GamaLaunchpads (gamatiles.com) through the router that
///         is live today, on a GIWA Sepolia fork, listed exactly as
///         `AddGamaTiles.s.sol` broadcasts.
/// @dev Skipped unless forked. Run as `LaunchVenues.fork.t.sol` describes; the
///      curves move between blocks, so pin a recent one.
contract GamaTilesForkTest is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant ETH_IN = 0.001 ether;

    LeviosaLaunchRouter constant ROUTER = LeviosaLaunchRouter(payable(0x1bca49D0bf659042bBc7Cd708910bf1BF6261482));
    address constant DEX = 0x12Cc0c179a214acef40f3F5ad94EC7628DC775AC;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant TRADER = address(0x7AD3);

    /// @dev The launchpad GAMA launches from now, and two of its legacy ones.
    address constant CURRENT = 0x7abbC4bB4Fb7aa2cEA082697E87B828A691141CB;
    address constant LEGACY_A = 0xb66be2Ab74D1E9aF56061f4D3857Ee9586Bd045C;
    address constant LEGACY_B = 0xD4FB2bA5E0fBe03f9C9A67EbF64d72baBca37a31;
    /// @dev On their curves at block 42,324,000.
    address constant CURRENT_TOKEN = 0x91198448721230aEd0d8AC61184Dc923139Cef47;
    address constant LEGACY_A_TOKEN = 0x215C8B83c1e4c4EbBEd042be2A01A1523539e448;
    address constant LEGACY_B_TOKEN = 0x2af95A753e35F4A9Fa5190EAa7E5E5bc1B5e631F;
    /// @dev Graduated from the current launchpad into a V2 pair.
    address constant GRADUATED_TOKEN = 0x4962Aca4AAAcc51eB686c9cc69100782B6a89644;

    uint256 deadline;
    uint16 buyFeeBps;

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
        buyFeeBps = ROUTER.buyFeeBps();
        vm.deal(TRADER, 5 ether);
        address[] memory launchpads = new address[](5);
        launchpads[0] = CURRENT;
        launchpads[1] = 0x386f640d0F943cD454FC283E9CeF719525d499Ac;
        launchpads[2] = 0xa16c57Dc50C585d0779c27c0C823336117e942B9;
        launchpads[3] = LEGACY_B;
        launchpads[4] = LEGACY_A;
        vm.startPrank(ROUTER.owner());
        LaunchVenueFns.registerGamaLaunchpad(ROUTER, launchpads, DEX);
        vm.stopPrank();
    }

    function _buy(address venue, address token, bytes memory data) private returns (uint256 tokensOut) {
        uint256 before = IERC20(token).balanceOf(TRADER);
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(
            LeviosaLaunchRouter.BuyOrder({
                venue: venue,
                curveFactory: address(0),
                token: token,
                minTokensOut: 1,
                maxFeeBps: buyFeeBps,
                deadline: deadline,
                data: data
            })
        );
        tokensOut = IERC20(token).balanceOf(TRADER) - before;
        assertGt(tokensOut, 0, "no tokens");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
    }

    function _sell(address venue, address token, uint256 amount, bytes memory data) private returns (uint256 ethOut) {
        uint256 before = TRADER.balance;
        vm.startPrank(TRADER);
        IERC20(token).approve(address(ROUTER), amount);
        ROUTER.sell(
            LeviosaLaunchRouter.SellOrder({
                venue: venue,
                curveFactory: address(0),
                token: token,
                amount: amount,
                minEthOut: 1,
                maxFeeBps: ROUTER.sellFeeBps(),
                deadline: deadline,
                data: data
            })
        );
        vm.stopPrank();
        ethOut = TRADER.balance - before;
        assertGt(ethOut, 0, "no ETH back");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
        // GAMA's newer tokens grant their launchpad an unlimited allowance from every holder, by design:
        // the router's own approval is what must be gone, and only a venue that is not the token's launchpad shows it.
        if (venue != CURRENT) assertEq(IERC20(token).allowance(address(ROUTER), venue), 0, "venue kept an allowance");
    }

    function _curveRoundTrip(string memory label, address launchpad, address token) private {
        (,,,,, bool graduated) = IGamaTilesLaunchpad(launchpad).curves(token);
        assertFalse(graduated, "not on its curve");
        uint256 bought = _buy(launchpad, token, abi.encodeCall(IGamaTilesLaunchpad.buy, (token, 1)));
        uint256 ethOut = _sell(launchpad, token, bought, abi.encodeCall(IGamaTilesLaunchpad.sell, (token, bought, 1)));
        console2.log(label, "bought", bought);
        console2.log(label, "sold for wei", ethOut);
    }

    function test_currentLaunchpadCurve() public forked {
        _curveRoundTrip("gama current", CURRENT, CURRENT_TOKEN);
    }

    function test_legacyLaunchpadCurves() public forked {
        _curveRoundTrip("gama legacy a", LEGACY_A, LEGACY_A_TOKEN);
        _curveRoundTrip("gama legacy b", LEGACY_B, LEGACY_B_TOKEN);
    }

    /// @dev A graduated token of the current launchpad still trades through it: the
    ///      launchpad swaps against the token's pair itself (its PoolTrade event),
    ///      and the token refuses transfers out of the pair to anyone else.
    function test_graduatedTradesThroughTheLaunchpad() public forked {
        (,,,,, bool graduated) = IGamaTilesLaunchpad(CURRENT).curves(GRADUATED_TOKEN);
        assertTrue(graduated, "not graduated");
        uint256 bought = _buy(CURRENT, GRADUATED_TOKEN, abi.encodeCall(IGamaTilesLaunchpad.buy, (GRADUATED_TOKEN, 1)));
        uint256 half = bought / 2;
        uint256 ethOut = _sell(CURRENT, GRADUATED_TOKEN, half, abi.encodeCall(IGamaTilesLaunchpad.sell, (GRADUATED_TOKEN, half, 1)));
        console2.log("gama graduated bought", bought);
        console2.log("gama graduated sold half for wei", ethOut);
    }

    /// @dev The plain V2 route fails for these tokens, which is why the SDK must send them to the launchpad.
    function test_graduatedV2RouteFails() public forked {
        address[] memory path = new address[](2);
        path[0] = WETH;
        path[1] = GRADUATED_TOKEN;
        vm.prank(TRADER);
        vm.expectRevert();
        ROUTER.buy{value: ETH_IN}(
            LeviosaLaunchRouter.BuyOrder({
                venue: DEX,
                curveFactory: address(0),
                token: GRADUATED_TOKEN,
                minTokensOut: 1,
                maxFeeBps: buyFeeBps,
                deadline: deadline,
                data: abi.encodeCall(IGamaV2Router.swapExactETHForTokens, (1, path, TRADER, deadline))
            })
        );
    }

    /// @dev The script lists only what is missing: the two launchpads already on the router stay as they are.
    function test_alreadyListedLaunchpadsStay() public forked {
        assertTrue(ROUTER.venues(0xF46502D7e16B8f10E86D2D0C82380bb28A10e06A), "first launchpad");
        assertTrue(ROUTER.venues(0x55923d4B411A858CE302f19E73632c53E5613411), "second launchpad");
        assertTrue(ROUTER.venues(CURRENT), "current launchpad");
    }
}
