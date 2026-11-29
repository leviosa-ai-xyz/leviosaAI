// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";
import {MockKRW} from "../src/mocks/MockKRW.sol";
import {Selectors} from "./utils/Selectors.sol";

contract LaunchToken is ERC20 {
    constructor(uint256 supply) ERC20("Launch", "LCH") {
        _mint(msg.sender, supply);
    }
}

/// @dev Takes 1% of every transfer, like a token whose tax survives a venue's own check.
contract TaxedToken is ERC20 {
    constructor(uint256 supply) ERC20("Taxed", "TAX") {
        _mint(msg.sender, supply);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0)) return super._update(from, to, value);
        uint256 tax = value / 100;
        super._update(from, address(0xdead), tax);
        super._update(from, to, value - tax);
    }
}

/// @dev A per-token bonding curve: pays the caller, can refund part of the order.
contract MockCurve {
    IERC20 public immutable token;
    uint256 public tokensPerEth = 1000;
    /// @dev Wei this curve will accept. Anything above is refunded.
    uint256 public room = type(uint256).max;
    /// @dev Share of offered tokens a sale takes, in bps. 10_000 takes all.
    uint256 public takeBps = 10_000;

    constructor(IERC20 token_) {
        token = token_;
    }

    function setRoom(uint256 room_) external {
        room = room_;
    }

    function setTakeBps(uint256 takeBps_) external {
        takeBps = takeBps_;
    }

    receive() external payable {}

    function buy() external payable {
        uint256 spent = msg.value > room ? room : msg.value;
        token.transfer(msg.sender, spent * tokensPerEth);
        if (msg.value > spent) {
            (bool ok,) = msg.sender.call{value: msg.value - spent}("");
            require(ok, "refund");
        }
    }

    function sell(uint256 amount) external {
        uint256 taken = (amount * takeBps) / 10_000;
        token.transferFrom(msg.sender, address(this), taken);
        (bool ok,) = msg.sender.call{value: taken / tokensPerEth}("");
        require(ok, "pay");
    }
}

contract MockFactory {
    mapping(address => address) public curveOf;

    function set(address token, address curve) external {
        curveOf[token] = curve;
    }
}

/// @dev A pump that names each token's graduated pool inside a struct, as
///      GIWA.MARKETS does with `curves(token)`.
contract MockPump {
    struct Curve {
        address creator;
        uint256 vToken;
        uint256 vEth;
        uint256 realEth;
        uint256 sold;
        uint256 createdAt;
        bool graduated;
        address pool;
    }

    mapping(address => Curve) public curves;
    bool public short;

    function setPool(address token, address pool) external {
        curves[token].pool = pool;
        curves[token].graduated = true;
    }

    function setShort(bool short_) external {
        short = short_;
    }

    /// @dev Returns fewer words than the voucher expects.
    function truncated(address) external pure returns (address) {
        return address(0xdead);
    }
}

contract MockWETH is ERC20 {
    constructor() ERC20("Wrapped Ether", "WETH") {}

    receive() external payable {}

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "withdraw");
    }
}

/// @dev A DEX router: pays a named recipient directly, and offers the same
///      pull and sweep helpers a real one does.
contract MockDexRouter {
    IERC20 public immutable token;
    MockWETH public immutable weth;

    constructor(IERC20 token_, MockWETH weth_) {
        token = token_;
        weth = weth_;
    }

    receive() external payable {}

    function swapExactEth(address recipient, uint256 amountOut) external payable {
        token.transfer(recipient, amountOut);
    }

    function swapExactEthShort(address recipient) external payable {
        token.transfer(recipient, 1);
    }

    /// @dev Pays in WETH, as a v3 router does.
    function swapToWeth(uint256 amountIn, address recipient) external {
        token.transferFrom(msg.sender, address(this), amountIn);
        weth.deposit{value: amountIn / 1000}();
        weth.transfer(recipient, amountIn / 1000);
    }

    function refundEth() external payable {
        (bool ok,) = msg.sender.call{value: address(this).balance}("");
        require(ok, "refund");
    }

    function pull(IERC20 from, uint256 amount) external payable {
        from.transferFrom(msg.sender, address(this), amount);
    }

    function sweep(IERC20 from, address recipient) external payable {
        from.transfer(recipient, from.balanceOf(address(this)));
    }

    function multicall(bytes[] calldata calls) external payable {
        for (uint256 i; i < calls.length; ++i) {
            (bool ok,) = address(this).delegatecall(calls[i]);
            require(ok, "multicall");
        }
    }
}

/// @dev Calls back into the router mid-trade.
contract ReentrantVenue {
    LeviosaLaunchRouter public immutable router;
    IERC20 public immutable token;

    constructor(LeviosaLaunchRouter router_, IERC20 token_) {
        router = router_;
        token = token_;
    }

    function attack() external payable {
        LeviosaLaunchRouter.BuyOrder memory order = LeviosaLaunchRouter.BuyOrder({
            venue: address(this),
            curveFactory: address(0),
            token: address(token),
            minTokensOut: 0,
            maxFeeBps: 10_000,
            deadline: block.timestamp,
            data: ""
        });
        router.buy{value: msg.value}(order);
    }
}

contract RejectingTreasury {
    receive() external payable {
        revert("no");
    }
}

contract Sacrifice {
    constructor(address payable to) payable {
        selfdestruct(to);
    }
}

contract LeviosaLaunchRouterTest is Test {
    uint16 constant FEE = 100; // 1%
    address constant OWNER = address(0xA);
    address constant TREASURY = address(0xFEE);
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);

    uint8 constant NONE = type(uint8).max;

    LeviosaLaunchRouter router;
    PolicyRegistry policy;
    MockWETH weth;
    LaunchToken token;
    MockCurve curve;
    MockFactory factory;
    MockDexRouter dex;

    function setUp() public {
        policy = new PolicyRegistry(address(this), KrwOracle(address(0)));
        weth = new MockWETH();
        router = new LeviosaLaunchRouter(OWNER, TREASURY, FEE, 0, policy, address(weth));
        token = new LaunchToken(1_000_000 ether);
        curve = new MockCurve(token);
        factory = new MockFactory();
        dex = new MockDexRouter(token, weth);

        token.transfer(address(curve), 400_000 ether);
        token.transfer(address(dex), 400_000 ether);
        token.transfer(ALICE, 1000 ether);
        vm.deal(address(curve), 10 ether);
        vm.deal(address(dex), 10 ether);
        vm.deal(ALICE, 10 ether);
        vm.deal(BOB, 10 ether);

        factory.set(address(token), address(curve));
        vm.startPrank(OWNER);
        router.setCurveFactory(address(factory), bytes4(keccak256("curveOf(address)")), 0);
        router.setVenue(address(dex), true);
        router.setVenueFn(address(factory), MockCurve.buy.selector, true, NONE);
        router.setVenueFn(address(factory), MockCurve.sell.selector, true, NONE);
        router.setVenueFn(address(dex), MockDexRouter.swapExactEth.selector, true, 0);
        router.setVenueFn(address(dex), MockDexRouter.swapExactEthShort.selector, true, 0);
        router.setVenueFn(address(dex), MockDexRouter.swapToWeth.selector, true, 1);
        router.setVenueFn(address(dex), MockDexRouter.refundEth.selector, true, NONE);
        router.setVenueFn(address(dex), MockDexRouter.multicall.selector, true, NONE);
        vm.stopPrank();
    }

    function _curveBuy(uint256 minOut) internal view returns (LeviosaLaunchRouter.BuyOrder memory) {
        return LeviosaLaunchRouter.BuyOrder({
            venue: address(curve),
            curveFactory: address(factory),
            token: address(token),
            minTokensOut: minOut,
            maxFeeBps: FEE,
            deadline: block.timestamp,
            data: abi.encodeCall(MockCurve.buy, ())
        });
    }

    function _curveSell(uint256 amount, uint256 minEthOut) internal view returns (LeviosaLaunchRouter.SellOrder memory) {
        return LeviosaLaunchRouter.SellOrder({
            venue: address(curve),
            curveFactory: address(factory),
            token: address(token),
            amount: amount,
            minEthOut: minEthOut,
            maxFeeBps: 0,
            deadline: block.timestamp,
            data: abi.encodeCall(MockCurve.sell, (amount))
        });
    }

    function _assertEmpty() internal view {
        assertEq(address(router).balance, 0, "router kept ETH");
        assertEq(token.balanceOf(address(router)), 0, "router kept tokens");
        assertEq(token.allowance(address(router), address(curve)), 0, "venue kept an allowance");
    }

    // --- buy ---------------------------------------------------------------

    function test_buyTakesFeeAndForwardsTheRest() public {
        vm.prank(ALICE);
        (uint256 tokensOut, uint256 fee) = router.buy{value: 1 ether}(_curveBuy(0));

        assertEq(fee, 0.01 ether);
        assertEq(TREASURY.balance, 0.01 ether);
        assertEq(address(curve).balance, 10.99 ether);
        assertEq(tokensOut, 990 ether);
        assertEq(token.balanceOf(ALICE), 1990 ether);
        _assertEmpty();
    }

    function test_buyThroughDexPaysTheWalletDirectly() public {
        LeviosaLaunchRouter.BuyOrder memory order = LeviosaLaunchRouter.BuyOrder({
            venue: address(dex),
            curveFactory: address(0),
            token: address(token),
            minTokensOut: 500 ether,
            maxFeeBps: FEE,
            deadline: block.timestamp,
            data: abi.encodeCall(MockDexRouter.swapExactEth, (ALICE, 500 ether))
        });
        vm.prank(ALICE);
        (uint256 tokensOut,) = router.buy{value: 1 ether}(order);

        assertEq(tokensOut, 500 ether);
        assertEq(TREASURY.balance, 0.01 ether);
        _assertEmpty();
    }

    /// @dev A wallet pays what it signed. Rebating the fee would need a way to
    ///      tell a venue's refund from ETH sent in to look like one, and there is none.
    function test_partialFillRefundsTheRestAndKeepsTheFee() public {
        curve.setRoom(0.495 ether); // half of the 0.99 that reaches the venue

        vm.prank(ALICE);
        (, uint256 fee) = router.buy{value: 1 ether}(_curveBuy(0));

        assertEq(fee, 0.01 ether);
        assertEq(TREASURY.balance, 0.01 ether);
        assertEq(ALICE.balance, 9.495 ether);
        _assertEmpty();
    }

    function test_minTokensOutIsMeasuredInTheWallet() public {
        // The venue pays 1 wei, which any venue-side floor of zero would accept.
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.venue = address(dex);
        order.curveFactory = address(0);
        order.minTokensOut = 2;
        order.data = abi.encodeCall(MockDexRouter.swapExactEthShort, (ALICE));

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.InsufficientTokensOut.selector, 1, 2));
        router.buy{value: 1 ether}(order);
    }

    function test_transferTaxFailsTheWalletFloor() public {
        TaxedToken taxed = new TaxedToken(1000 ether);
        MockCurve taxedCurve = new MockCurve(taxed);
        taxed.transfer(address(taxedCurve), 900 ether);
        factory.set(address(taxed), address(taxedCurve));

        // 0.099 ETH reaches the curve, which sends 99 tokens. Two taxed hops later
        // the wallet holds less than that, and only the wallet's balance counts.
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(99 ether);
        order.venue = address(taxedCurve);
        order.token = address(taxed);

        vm.prank(ALICE);
        vm.expectPartialRevert(LeviosaLaunchRouter.InsufficientTokensOut.selector);
        router.buy{value: 0.1 ether}(order);
    }

    function test_feeRaisedAfterSigningReverts() public {
        vm.prank(OWNER);
        router.setFees(200, 0);

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.FeeAboveAgreed.selector, 200, FEE));
        router.buy{value: 1 ether}(_curveBuy(0));
    }

    function test_expiredOrderReverts() public {
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        vm.warp(block.timestamp + 1);

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.Expired.selector, order.deadline));
        router.buy{value: 1 ether}(order);
    }

    function test_zeroValueBuyReverts() public {
        vm.prank(ALICE);
        vm.expectRevert(LeviosaLaunchRouter.ZeroAmount.selector);
        router.buy(_curveBuy(0));
    }

    // --- venue checks ------------------------------------------------------

    function test_unlistedVenueReverts() public {
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.curveFactory = address(0);

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.VenueNotAllowed.selector, address(curve)));
        router.buy{value: 1 ether}(order);
    }

    function test_curveTheFactoryDoesNotVouchForReverts() public {
        MockCurve fake = new MockCurve(token);
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.venue = address(fake);

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.CurveNotVouched.selector, address(factory), address(token), address(fake)
            )
        );
        router.buy{value: 1 ether}(order);
    }

    function test_unregisteredFactoryVouchesForNothing() public {
        MockFactory rogue = new MockFactory();
        rogue.set(address(token), address(curve));
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.curveFactory = address(rogue);

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.CurveNotVouched.selector, address(rogue), address(token), address(curve)
            )
        );
        router.buy{value: 1 ether}(order);
    }

    function test_voucherReadsTheNamedWordOfAStruct() public {
        MockPump pump = new MockPump();
        MockCurve pool = new MockCurve(token);
        token.transfer(address(pool), 1000 ether);
        pump.setPool(address(token), address(pool));
        vm.prank(OWNER);
        router.setCurveFactory(address(pump), bytes4(keccak256("curves(address)")), 7);
        vm.prank(OWNER);
        router.setVenueFn(address(pump), MockCurve.buy.selector, true, NONE);

        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.venue = address(pool);
        order.curveFactory = address(pump);

        vm.prank(ALICE);
        (uint256 tokensOut,) = router.buy{value: 0.1 ether}(order);
        assertEq(tokensOut, 99 ether);

        // The creator sits at word 0 and must not be taken for the venue.
        assertFalse(router.isVenue(address(0), address(pump), address(token)));
        assertTrue(router.isVenue(address(pool), address(pump), address(token)));
    }

    function test_voucherRefusesAShortReturn() public {
        MockPump pump = new MockPump();
        vm.prank(OWNER);
        router.setCurveFactory(address(pump), MockPump.truncated.selector, 1);
        assertFalse(router.isVenue(address(0xdead), address(pump), address(token)));
    }

    function test_isVenueMatchesTheChecks() public view {
        assertTrue(router.isVenue(address(curve), address(factory), address(token)));
        assertTrue(router.isVenue(address(dex), address(0), address(token)));
        assertFalse(router.isVenue(address(curve), address(0), address(token)));
        assertFalse(router.isVenue(address(dex), address(factory), address(token)));
    }

    function test_venueFailureBubblesUp() public {
        vm.prank(OWNER);
        router.setVenueFn(address(factory), bytes4(hex"deadbeef"), true, NONE);
        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.data = hex"deadbeef";

        vm.prank(ALICE);
        vm.expectPartialRevert(LeviosaLaunchRouter.VenueCallFailed.selector);
        router.buy{value: 1 ether}(order);
    }

    function test_venueCannotReenter() public {
        ReentrantVenue venue = new ReentrantVenue(router, token);
        vm.startPrank(OWNER);
        router.setVenue(address(venue), true);
        router.setVenueFn(address(venue), ReentrantVenue.attack.selector, true, NONE);
        vm.stopPrank();

        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.venue = address(venue);
        order.curveFactory = address(0);
        order.data = abi.encodeCall(ReentrantVenue.attack, ());

        vm.prank(ALICE);
        vm.expectPartialRevert(LeviosaLaunchRouter.VenueCallFailed.selector);
        router.buy{value: 1 ether}(order);
    }

    // --- what may be forwarded ---------------------------------------------

    function _dexBuy(bytes memory data) internal view returns (LeviosaLaunchRouter.BuyOrder memory) {
        return LeviosaLaunchRouter.BuyOrder({
            venue: address(dex),
            curveFactory: address(0),
            token: address(token),
            minTokensOut: 0,
            maxFeeBps: FEE,
            deadline: block.timestamp,
            data: data
        });
    }

    function _dexSell(uint256 amount, bytes memory data) internal view returns (LeviosaLaunchRouter.SellOrder memory) {
        return LeviosaLaunchRouter.SellOrder({
            venue: address(dex),
            curveFactory: address(0),
            token: address(token),
            amount: amount,
            minEthOut: 0,
            maxFeeBps: 0,
            deadline: block.timestamp,
            data: data
        });
    }

    function test_unlistedFunctionOfAListedVenueIsRefused() public {
        bytes memory data = abi.encodeCall(MockDexRouter.sweep, (token, BOB));

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), MockDexRouter.sweep.selector
            )
        );
        router.buy{value: 1 ether}(_dexBuy(data));
    }

    /// @dev The drain this table exists for: hand the venue a token, sweep it out.
    function test_multicallIsCheckedCallByCall() public {
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(MockDexRouter.pull, (token, 100 ether));
        calls[1] = abi.encodeCall(MockDexRouter.sweep, (token, BOB));

        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), MockDexRouter.pull.selector
            )
        );
        router.sell(_dexSell(100 ether, abi.encodeCall(MockDexRouter.multicall, (calls))));
        vm.stopPrank();
    }

    function test_multicallOfListedFunctionsGoesThrough() public {
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(MockDexRouter.swapExactEth, (ALICE, 500 ether));
        calls[1] = abi.encodeCall(MockDexRouter.refundEth, ());

        vm.prank(ALICE);
        (uint256 tokensOut, uint256 fee) = router.buy{value: 1 ether}(_dexBuy(abi.encodeCall(MockDexRouter.multicall, (calls))));

        assertEq(tokensOut, 500 ether);
        assertEq(fee, 0.01 ether);
        assertEq(address(dex).balance, 0, "the refund drained the venue into the buyer");
        _assertEmpty();
    }

    function test_multicallInsideAMulticallIsRefused() public {
        bytes[] memory inner = new bytes[](1);
        inner[0] = abi.encodeCall(MockDexRouter.sweep, (token, BOB));
        bytes[] memory outer = new bytes[](1);
        outer[0] = abi.encodeCall(MockDexRouter.multicall, (inner));

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), MockDexRouter.multicall.selector
            )
        );
        router.buy{value: 1 ether}(_dexBuy(abi.encodeCall(MockDexRouter.multicall, (outer))));
    }

    function test_multicallOffTheListIsRefused() public {
        vm.prank(OWNER);
        router.setVenueFn(address(dex), MockDexRouter.multicall.selector, false, NONE);

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), MockDexRouter.multicall.selector
            )
        );
        router.buy{value: 1 ether}(_dexBuy(abi.encodeCall(MockDexRouter.multicall, (new bytes[](0)))));
    }

    function test_buyCannotPayAThirdParty() public {
        bytes memory data = abi.encodeCall(MockDexRouter.swapExactEth, (BOB, 500 ether));

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                MockDexRouter.swapExactEth.selector,
                uint256(uint160(BOB))
            )
        );
        router.buy{value: 1 ether}(_dexBuy(data));
    }

    function test_recipientWithDirtyBitsIsRefused() public {
        uint256 dirty = uint256(uint160(ALICE)) | (1 << 200);
        bytes memory data = abi.encodePacked(MockDexRouter.swapExactEth.selector, dirty, uint256(500 ether));

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector, MockDexRouter.swapExactEth.selector, dirty
            )
        );
        router.buy{value: 1 ether}(_dexBuy(data));
    }

    function test_recipientPastTheEndOfTheCallIsRefused() public {
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), MockDexRouter.swapExactEth.selector
            )
        );
        router.buy{value: 1 ether}(_dexBuy(abi.encodePacked(MockDexRouter.swapExactEth.selector)));
    }

    function test_callTooShortToNameAFunctionIsRefused() public {
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), bytes4(0))
        );
        router.buy{value: 1 ether}(_dexBuy(hex"01"));
    }

    /// @dev The fee and the floor are measured on proceeds that land here.
    function test_saleCannotPayTheCallerDirectly() public {
        bytes memory data = abi.encodeCall(MockDexRouter.swapToWeth, (100 ether, ALICE));

        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                MockDexRouter.swapToWeth.selector,
                uint256(uint160(ALICE))
            )
        );
        router.sell(_dexSell(100 ether, data));
        vm.stopPrank();
    }

    function test_salePaidInWethIsUnwrappedForTheFloorAndFee() public {
        vm.prank(OWNER);
        router.setFees(FEE, 200);

        bytes memory data = abi.encodeCall(MockDexRouter.swapToWeth, (100 ether, address(router)));
        LeviosaLaunchRouter.SellOrder memory order = _dexSell(100 ether, data);
        order.maxFeeBps = 200;
        order.minEthOut = 0.098 ether;

        uint256 before = ALICE.balance;
        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        (uint256 ethOut, uint256 fee) = router.sell(order);
        vm.stopPrank();

        assertEq(ethOut, 0.098 ether);
        assertEq(fee, 0.002 ether);
        assertEq(ALICE.balance - before, 0.098 ether);
        assertEq(TREASURY.balance, 0.002 ether);
        assertEq(weth.balanceOf(address(router)), 0);
        assertEq(token.allowance(address(router), address(dex)), 0);
        _assertEmpty();
    }

    /// @dev A compromised owner key lists a token as a venue. Bob's leftover
    ///      allowance to the router must still be out of reach.
    function test_transferFromStaysOutWhateverTheTableSays() public {
        vm.startPrank(OWNER);
        router.setVenue(address(token), true);
        router.setVenueFn(address(token), IERC20.transferFrom.selector, true, NONE);
        vm.stopPrank();

        token.transfer(BOB, 100 ether);
        vm.prank(BOB);
        token.approve(address(router), type(uint256).max);

        LeviosaLaunchRouter.SellOrder memory order = _dexSell(1, abi.encodeCall(IERC20.transferFrom, (BOB, ALICE, 100 ether)));
        order.venue = address(token);

        vm.startPrank(ALICE);
        token.approve(address(router), 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(token), IERC20.transferFrom.selector
            )
        );
        router.sell(order);
        vm.stopPrank();
    }

    function test_tokensThePolicyListsAreRefused() public {
        policy.setTarget(address(token), true, new address[](0));

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.ProtectedToken.selector, address(token)));
        router.buy{value: 1 ether}(_curveBuy(0));

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.ProtectedToken.selector, address(token)));
        router.sell(_curveSell(1 ether, 0));
    }

    // --- sell --------------------------------------------------------------

    function test_sellPaysTheCallerAndClearsAllowances() public {
        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        (uint256 ethOut, uint256 fee) = router.sell(_curveSell(100 ether, 0.1 ether));
        vm.stopPrank();

        assertEq(ethOut, 0.1 ether);
        assertEq(fee, 0);
        assertEq(ALICE.balance, 10.1 ether);
        assertEq(token.balanceOf(ALICE), 900 ether);
        _assertEmpty();
    }

    function test_sellChargesTheSellFeeWhenSet() public {
        vm.prank(OWNER);
        router.setFees(FEE, 50);

        LeviosaLaunchRouter.SellOrder memory order = _curveSell(100 ether, 0);
        order.maxFeeBps = 50;

        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        (uint256 ethOut, uint256 fee) = router.sell(order);
        vm.stopPrank();

        assertEq(fee, 0.0005 ether);
        assertEq(ethOut, 0.0995 ether);
        assertEq(TREASURY.balance, 0.0005 ether);
    }

    function test_unsoldTokensGoBack() public {
        curve.setTakeBps(5000);

        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        router.sell(_curveSell(100 ether, 0));
        vm.stopPrank();

        assertEq(token.balanceOf(ALICE), 950 ether);
        _assertEmpty();
    }

    function test_sellBelowFloorReverts() public {
        vm.startPrank(ALICE);
        token.approve(address(router), 100 ether);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.InsufficientEthOut.selector, 0.1 ether, 1 ether));
        router.sell(_curveSell(100 ether, 1 ether));
        vm.stopPrank();
    }

    /// @dev The property that makes a leftover allowance harmless.
    function test_sellOnlyEverPullsFromTheCaller() public {
        vm.prank(ALICE);
        token.approve(address(router), type(uint256).max);

        // Bob owns nothing and asks to sell, hoping to reach Alice's allowance.
        vm.prank(BOB);
        vm.expectRevert();
        router.sell(_curveSell(100 ether, 0));

        assertEq(token.balanceOf(ALICE), 1000 ether);
    }

    // --- direct-venue fee --------------------------------------------------

    function test_payFeeForwardsToTheTreasury() public {
        vm.prank(ALICE);
        vm.expectEmit(address(router));
        emit LeviosaLaunchRouter.FeePaid(ALICE, address(token), 0.02 ether);
        router.payFee{value: 0.02 ether}(address(token));

        assertEq(TREASURY.balance, 0.02 ether);
        assertEq(address(router).balance, 0);
    }

    // --- stray ETH ---------------------------------------------------------

    function test_ethBetweenTradesIsRefused() public {
        vm.prank(ALICE);
        vm.expectRevert();
        (bool ok,) = address(router).call{value: 1 ether}("");
        (ok);
    }

    /// @dev A selfdestruct cannot be refused. It must not brick a buy or waive its fee.
    function test_forcedEthCannotBreakABuyOrItsFee() public {
        new Sacrifice{value: 5 ether}(payable(address(router)));
        assertEq(address(router).balance, 5 ether);

        vm.prank(ALICE);
        (, uint256 fee) = router.buy{value: 1 ether}(_curveBuy(0));

        assertEq(fee, 0.01 ether);
        assertEq(TREASURY.balance, 0.01 ether);
        // The forced ETH is nobody's: it stays, and the next buyer does not get it.
        assertEq(address(router).balance, 5 ether);
    }

    // --- owner -------------------------------------------------------------

    function test_feesAreCapped() public {
        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.FeeTooHigh.selector, 301));
        router.setFees(301, 0);

        vm.prank(OWNER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.FeeTooHigh.selector, 301));
        router.setFees(0, 301);

        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.FeeTooHigh.selector, 301));
        new LeviosaLaunchRouter(OWNER, TREASURY, 301, 0, policy, address(weth));
    }

    function test_onlyOwnerConfigures() public {
        vm.startPrank(ALICE);
        vm.expectRevert();
        router.setFees(0, 0);
        vm.expectRevert();
        router.setTreasury(ALICE);
        vm.expectRevert();
        router.setVenue(ALICE, true);
        vm.expectRevert();
        router.setCurveFactory(ALICE, bytes4(0x12345678), 0);
        vm.expectRevert();
        router.setVenueFn(ALICE, bytes4(0x12345678), true, NONE);
        vm.stopPrank();
    }

    function test_ownershipTransferTakesTwoSteps() public {
        vm.prank(OWNER);
        router.transferOwnership(BOB);
        assertEq(router.owner(), OWNER);

        vm.prank(BOB);
        router.acceptOwnership();
        assertEq(router.owner(), BOB);
    }

    function test_rejectingTreasuryRevertsTheTrade() public {
        RejectingTreasury treasury = new RejectingTreasury();
        vm.prank(OWNER);
        router.setTreasury(address(treasury));

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(LeviosaLaunchRouter.EthTransferFailed.selector, address(treasury)));
        router.buy{value: 1 ether}(_curveBuy(0));
    }

    function test_quoteBuyFee() public view {
        (uint256 fee, uint256 net) = router.quoteBuyFee(1 ether);
        assertEq(fee, 0.01 ether);
        assertEq(net, 0.99 ether);
    }

    function testFuzz_feeNeverExceedsTheCap(uint96 ethIn, uint16 feeBps) public {
        feeBps = uint16(bound(feeBps, 0, router.MAX_FEE_BPS()));
        ethIn = uint96(bound(ethIn, 1, 100 ether));
        vm.prank(OWNER);
        router.setFees(feeBps, 0);
        vm.deal(ALICE, ethIn);

        LeviosaLaunchRouter.BuyOrder memory order = _curveBuy(0);
        order.maxFeeBps = feeBps;
        vm.prank(ALICE);
        (, uint256 fee) = router.buy{value: ethIn}(order);

        assertLe(fee, (uint256(ethIn) * feeBps) / 10_000);
        assertEq(TREASURY.balance, fee);
        _assertEmpty();
    }
}

/// @dev The router as a wallet reaches it: from an EOA under a real EIP-7702
///      delegation, through every policy check.
contract LaunchRouterUnderDelegateTest is Test {
    uint256 constant USER_PK = 0xA11CE;
    uint256 constant KRW_PER_ETH = 5_000_000e18;
    address constant TREASURY = address(0xFEE);

    address user;
    LeviosaDelegate delegate;
    PolicyRegistry policy;
    KrwOracle oracle;
    MockKRW krw;
    MockWETH weth;
    LeviosaLaunchRouter router;
    LaunchToken token;
    MockCurve curve;
    MockFactory factory;

    function setUp() public {
        user = vm.addr(USER_PK);
        oracle = new KrwOracle(address(this));
        krw = new MockKRW(address(this));
        policy = new PolicyRegistry(address(this), oracle);
        delegate = new LeviosaDelegate(policy, SessionScope(address(0)));

        oracle.setFeed(address(krw), 1e18, 18);
        oracle.setFeed(address(0), KRW_PER_ETH, 18);
        policy.setTierLimits(0, 1_000_000e18, 1_000_000e18, 300_000e18);

        weth = new MockWETH();
        router = new LeviosaLaunchRouter(address(this), TREASURY, 100, 0, policy, address(weth));
        token = new LaunchToken(1_000_000 ether);
        curve = new MockCurve(token);
        factory = new MockFactory();
        token.transfer(address(curve), 500_000 ether);
        token.transfer(user, 1000 ether);
        vm.deal(address(curve), 1 ether);
        factory.set(address(token), address(curve));
        router.setCurveFactory(address(factory), bytes4(keccak256("curveOf(address)")), 0);
        router.setVenueFn(address(factory), MockCurve.buy.selector, true, type(uint8).max);
        router.setVenueFn(address(factory), MockCurve.sell.selector, true, type(uint8).max);

        // What the deploy script does: the router is the one allowlisted target,
        // and it declares the assets the policy protects.
        address[] memory protectedAssets = new address[](1);
        protectedAssets[0] = address(krw);
        policy.setTarget(address(router), true, protectedAssets);
        policy.setSpender(address(router), true);
        policy.setCalls(address(router), Selectors.list(router.buy.selector, router.sell.selector, router.payFee.selector), true);

        krw.mint(user, 1_000_000e18);
        vm.deal(user, 1 ether);
        vm.signAndAttachDelegation(address(delegate), USER_PK);
    }

    function _acct() internal view returns (LeviosaDelegate) {
        return LeviosaDelegate(payable(user));
    }

    function _exec(LeviosaDelegate.Call[] memory calls, uint256 maxOutflowKrw) internal {
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, maxOutflowKrw, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        _acct().execute(calls, assets, maxOutflowKrw, nonce, deadline, abi.encodePacked(r, s, v), "");
    }

    function _buyCall(uint256 value) internal view returns (LeviosaDelegate.Call[] memory calls) {
        LeviosaLaunchRouter.BuyOrder memory order = LeviosaLaunchRouter.BuyOrder({
            venue: address(curve),
            curveFactory: address(factory),
            token: address(token),
            minTokensOut: 1,
            maxFeeBps: 100,
            deadline: block.timestamp + 1 hours,
            data: abi.encodeCall(MockCurve.buy, ())
        });
        calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(router),
            value: value,
            data: abi.encodeCall(LeviosaLaunchRouter.buy, (order))
        });
    }

    function _sellCalls(address sold, uint256 amount) internal view returns (LeviosaDelegate.Call[] memory calls) {
        LeviosaLaunchRouter.SellOrder memory order = LeviosaLaunchRouter.SellOrder({
            venue: address(curve),
            curveFactory: address(factory),
            token: address(token),
            amount: amount,
            minEthOut: 0,
            maxFeeBps: 0,
            deadline: block.timestamp + 1 hours,
            data: abi.encodeCall(MockCurve.sell, (amount))
        });
        order.token = sold;
        calls = new LeviosaDelegate.Call[](2);
        calls[0] = LeviosaDelegate.Call({
            to: sold,
            value: 0,
            data: abi.encodeCall(IERC20.approve, (address(router), amount))
        });
        calls[1] = LeviosaDelegate.Call({
            to: address(router),
            value: 0,
            data: abi.encodeCall(LeviosaLaunchRouter.sell, (order))
        });
    }

    function test_buyRunsThroughThePolicyAndPaysTheFee() public {
        _exec(_buyCall(0.01 ether), 50_000e18);

        assertEq(TREASURY.balance, 0.0001 ether);
        assertEq(token.balanceOf(user), 1000 ether + 9.9 ether);
        assertEq(user.balance, 0.99 ether);
        // ₩50,000 of ETH, measured by the delegate, not declared by the planner.
        assertEq(_acct().remainingDailyKrw(), 950_000e18);
    }

    function test_buyAboveTheSignedCeilingReverts() public {
        LeviosaDelegate.Call[] memory calls = _buyCall(0.01 ether);
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 49_999e18, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.OutflowExceedsDeclared.selector, 50_000e18, 49_999e18));
        _acct().execute(calls, assets, 49_999e18, nonce, deadline, sig, "");
    }

    function test_buyAboveTheTierLimitReverts() public {
        vm.deal(user, 1 ether);
        LeviosaDelegate.Call[] memory calls = _buyCall(0.5 ether); // ₩2,500,000 at tier 0
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 2_500_000e18, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.PerTxLimitExceeded.selector, 2_500_000e18, 1_000_000e18)
        );
        _acct().execute(calls, assets, 2_500_000e18, nonce, deadline, sig, "");
    }

    function test_launchTokenSellsThroughAnApprovalItCouldNotOtherwiseMake() public {
        assertFalse(policy.allowedTarget(address(token)));

        _exec(_sellCalls(address(token), 100 ether), 0);

        assertEq(token.balanceOf(user), 900 ether);
        assertEq(user.balance, 1 ether + 0.1 ether);
        assertEq(token.allowance(user, address(router)), 0);
    }

    function test_approvalToAnUnknownSpenderIsStillRefused() public {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(token),
            value: 0,
            data: abi.encodeCall(IERC20.approve, (address(0xBAD), 1 ether))
        });
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 0, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, address(token)));
        _acct().execute(calls, assets, 0, nonce, deadline, sig, "");
    }

    function test_otherCallsToAnUnlistedTokenAreStillRefused() public {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(token),
            value: 0,
            data: abi.encodeCall(IERC20.transfer, (address(0xBAD), 1 ether))
        });
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 0, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, address(token)));
        _acct().execute(calls, assets, 0, nonce, deadline, sig, "");
    }

    function test_approvalCarryingValueIsRefused() public {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(token),
            value: 1,
            data: abi.encodeCall(IERC20.approve, (address(router), 1 ether))
        });
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 0, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, address(token)));
        _acct().execute(calls, assets, 0, nonce, deadline, sig, "");
    }

    /// @dev The escape the router must not open: routing a protected asset
    ///      through a "sale", where its outflow is measured but Verified Transfer
    ///      never sees a recipient. It does not get as far as a venue.
    function test_protectedAssetCannotLeaveThroughARouterSale() public {
        MockCurve krwCurve = new MockCurve(IERC20(address(krw)));
        factory.set(address(krw), address(krwCurve));
        vm.deal(address(krwCurve), 1000 ether);

        LeviosaDelegate.Call[] memory calls = _sellCalls(address(krw), 500_000e18);
        calls[1].data = abi.encodeCall(
            LeviosaLaunchRouter.sell,
            (
                LeviosaLaunchRouter.SellOrder({
                    venue: address(krwCurve),
                    curveFactory: address(factory),
                    token: address(krw),
                    amount: 500_000e18,
                    minEthOut: 0,
                    maxFeeBps: 0,
                    deadline: block.timestamp + 1 hours,
                    data: abi.encodeCall(MockCurve.sell, (500_000e18))
                })
            )
        );

        // Allowing the target is what makes it a protected asset at all.
        address[] memory krwAsset = new address[](1);
        krwAsset[0] = address(krw);
        policy.setTarget(address(krw), true, krwAsset);
        policy.setCalls(address(krw), Selectors.list(IERC20.approve.selector), true);

        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 500_000e18, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaDelegate.CallFailed.selector,
                1,
                abi.encodeWithSelector(LeviosaLaunchRouter.ProtectedToken.selector, address(krw))
            )
        );
        _acct().execute(calls, assets, 500_000e18, nonce, deadline, sig, "");
    }

    /// @dev A launch token has no price, so the policy measures nothing here.
    ///      The table is all that stands between a signed batch and a sweep.
    function test_launchTokenCannotBeSweptOutThroughAVenue() public {
        MockDexRouter dex = new MockDexRouter(token, weth);
        router.setVenue(address(dex), true);
        router.setVenueFn(address(dex), MockDexRouter.multicall.selector, true, type(uint8).max);

        bytes[] memory steps = new bytes[](2);
        steps[0] = abi.encodeCall(MockDexRouter.pull, (token, 100 ether));
        steps[1] = abi.encodeCall(MockDexRouter.sweep, (token, address(0xBAD1)));

        LeviosaDelegate.Call[] memory calls = _sellCalls(address(token), 100 ether);
        calls[1].data = abi.encodeCall(
            LeviosaLaunchRouter.sell,
            (
                LeviosaLaunchRouter.SellOrder({
                    venue: address(dex),
                    curveFactory: address(0),
                    token: address(token),
                    amount: 100 ether,
                    minEthOut: 0,
                    maxFeeBps: 0,
                    deadline: block.timestamp + 1 hours,
                    data: abi.encodeCall(MockDexRouter.multicall, (steps))
                })
            )
        );

        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 0, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaDelegate.CallFailed.selector,
                1,
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.VenueFnNotAllowed.selector, address(dex), MockDexRouter.pull.selector
                )
            )
        );
        _acct().execute(calls, assets, 0, nonce, deadline, sig, "");
    }
}
