// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {MockKRW} from "../src/mocks/MockKRW.sol";
import {Selectors} from "./utils/Selectors.sol";
import {MockWETH} from "./LeviosaLaunchRouter.t.sol";

contract Launched is ERC20 {
    constructor() ERC20("Launched", "L") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev One contract trading many tokens, paying its caller, as GiwaTools,
///      the Gama launchpads, Floor1 and Vorda do. The token is in the calldata.
contract MultiTokenVenue {
    function buy(address token, uint256) external payable {
        Launched(token).mint(msg.sender, msg.value * 1000);
    }
}

/// @dev A venue that also owns the router, and raises the sell fee while it
///      holds control.
contract FeeRaisingVenue {
    LeviosaLaunchRouter public router;

    function setRouter(LeviosaLaunchRouter router_) external {
        router = router_;
    }

    function sell(address token, uint256 amount, uint256) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        router.setFees(100, 300);
        payable(msg.sender).transfer(1 ether);
    }

    receive() external payable {}
}

/// @notice Findings from a second, automated scan that the source now closes.
///         The session-key regrant finding is covered in `LeviosaSession.t.sol`.
contract ScanRegressionsTest is Test {
    address constant TREASURY = address(0x7EA);
    address constant VICTIM = address(0xA11CE);
    address constant THIEF = address(0xBAD);

    KrwOracle oracle;
    PolicyRegistry policy;
    address weth;

    function setUp() public {
        oracle = new KrwOracle(address(this));
        policy = new PolicyRegistry(address(this), oracle);
        weth = address(new MockWETH());
    }

    // --- a buy that pays out a token other than the one ordered --------------

    function _buy(LeviosaLaunchRouter router, address venue, address ordered, address paid)
        internal
        view
        returns (LeviosaLaunchRouter.BuyOrder memory)
    {
        return LeviosaLaunchRouter.BuyOrder({
            venue: venue,
            curveFactory: address(0),
            token: ordered,
            minTokensOut: 0,
            maxFeeBps: router.buyFeeBps(),
            deadline: block.timestamp,
            data: abi.encodeCall(MultiTokenVenue.buy, (paid, 0))
        });
    }

    function test_tokensAnEarlierBuyLeftAreNotTheNextBuyers() public {
        LeviosaLaunchRouter router = new LeviosaLaunchRouter(address(this), TREASURY, 100, 100, policy, weth);
        MultiTokenVenue venue = new MultiTokenVenue();
        router.setVenue(address(venue), true);
        router.setVenueFn(address(venue), MultiTokenVenue.buy.selector, true, router.NO_RECIPIENT());
        Launched x = new Launched();
        Launched decoy = new Launched();
        vm.deal(VICTIM, 1 ether);
        vm.deal(THIEF, 1 ether);

        LeviosaLaunchRouter.BuyOrder memory order = _buy(router, address(venue), address(decoy), address(x));
        vm.prank(VICTIM);
        router.buy{value: 1 ether}(order);
        uint256 stranded = x.balanceOf(address(router));
        assertGt(stranded, 0);

        order = _buy(router, address(venue), address(x), address(x));
        vm.prank(THIEF);
        router.buy{value: 1000 wei}(order);
        // The thief gets what their own ETH bought, after the fee, and none of the stranded tokens.
        (, uint256 net) = router.quoteBuyFee(1000 wei);
        assertEq(x.balanceOf(THIEF), net * 1000);
        assertEq(x.balanceOf(address(router)), stranded);
    }

    // --- a fee raised while the venue runs -----------------------------------

    function test_theSellFeeIsTheRateCheckedBeforeTheVenueRuns() public {
        FeeRaisingVenue venue = new FeeRaisingVenue();
        LeviosaLaunchRouter router = new LeviosaLaunchRouter(address(this), TREASURY, 100, 100, policy, weth);
        router.setVenue(address(venue), true);
        router.setVenueFn(address(venue), FeeRaisingVenue.sell.selector, true, router.NO_RECIPIENT());
        router.transferOwnership(address(venue));
        vm.prank(address(venue));
        router.acceptOwnership();
        venue.setRouter(router);
        vm.deal(address(venue), 1 ether);

        Launched x = new Launched();
        x.mint(VICTIM, 100);
        vm.startPrank(VICTIM);
        x.approve(address(router), 100);
        (uint256 ethOut, uint256 fee) = router.sell(
            LeviosaLaunchRouter.SellOrder({
                venue: address(venue),
                curveFactory: address(0),
                token: address(x),
                amount: 100,
                minEthOut: 0,
                maxFeeBps: 100,
                deadline: block.timestamp,
                data: abi.encodeCall(FeeRaisingVenue.sell, (address(x), 100, 0))
            })
        );
        vm.stopPrank();

        assertEq(router.sellFeeBps(), 300);
        assertEq(fee, 0.01 ether);
        assertEq(ethOut, 0.99 ether);
    }

    // --- a transfer to address zero ------------------------------------------

    function test_aTransferToAddressZeroIsRefused() public {
        uint256 userPk = 0xA11CE;
        address user = vm.addr(userPk);
        MockKRW krw = new MockKRW(address(this));
        LeviosaDelegate delegate = new LeviosaDelegate(policy, SessionScope(address(0)));
        oracle.setFeed(address(krw), 1e18, 18);
        policy.setTierLimits(0, 1_000_000e18, 1_000_000e18, 0);
        address[] memory assets = new address[](1);
        assets[0] = address(krw);
        policy.setTarget(address(krw), true, assets);
        policy.setCalls(address(krw), Selectors.list(IERC20.transfer.selector, IERC20.approve.selector), true);
        krw.mint(user, 1_000e18);
        vm.signAndAttachDelegation(address(delegate), userPk);

        LeviosaDelegate acct = LeviosaDelegate(payable(user));
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({to: address(krw), value: 0, data: abi.encodeCall(IERC20.transfer, (address(0), 1e18))});
        address[] memory none = new address[](0);
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(userPk, acct.hashBatch(calls, none, 1e18, 0, deadline));

        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.MalformedCall.selector, address(krw), IERC20.transfer.selector));
        acct.execute(calls, none, 1e18, 0, deadline, abi.encodePacked(r, s, v), "");
    }
}
