// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";

/// @dev Soom's own types, from its verified sources.
struct SoomFeeSplit {
    uint16 creator;
    uint16 holders;
    uint16 burn;
}

struct SoomModuleInit {
    address module;
    bytes settings;
}

struct SoomLaunchParams {
    string name;
    string symbol;
    string metadataURI;
    uint16 feeBps;
    SoomFeeSplit split;
    uint16 devBuyBps;
    uint256 maxDevBuyCost;
    uint32 devBuyCliff;
    uint32 devBuyVest;
    SoomModuleInit[] modules;
    bytes32 salt;
}

interface ISoomFactory {
    function launch(SoomLaunchParams calldata p, uint256 configId, bytes32 expectedTerms)
        external
        payable
        returns (address token, bytes32 poolId);
    function previewTerms(uint256 configId) external view returns (bytes32);
}

interface ISoomHook {
    function tradeTerms(address token, address trader, bool isBuy)
        external
        view
        returns (uint256 feeBps, uint256 extraBps, uint256 snipeBps, address refusedBy);
    function poolIdOf(address token) external view returns (bytes32);
}

interface ISoomRouter {
    function buy(address token, uint256 minTokensOut, address recipient, uint256 deadline)
        external
        payable
        returns (uint256 tokensOut);
    function sell(address token, uint256 tokensIn, uint256 minQuoteOut, address recipient, uint256 deadline)
        external
        returns (uint256 quoteOut);
    function sellWithPermit(
        address token,
        uint256 tokensIn,
        uint256 minQuoteOut,
        address recipient,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (uint256 quoteOut);
}

interface ISoomHolderToken {
    function rewardsOf(address account) external view returns (uint256);
}

/// @notice Soom through the router that is live today, on a GIWA Sepolia fork,
///         registered exactly as `AddSoom.s.sol` broadcasts. Fork at 41831500 or later.
/// @dev Skipped unless forked. Run as `LaunchVenues.fork.t.sol` describes.
contract SoomForkTest is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant ETH_IN = 0.001 ether;

    LeviosaLaunchRouter constant ROUTER = LeviosaLaunchRouter(payable(0x1bca49D0bf659042bBc7Cd708910bf1BF6261482));
    ISoomFactory constant FACTORY = ISoomFactory(0x9c0127D5caEdcd6C6cb16666E66a84568162d8BD);
    address constant SOOM_ROUTER = 0x17Daa97065359D4530f227233a05227dB84c8386;
    ISoomHook constant HOOK = ISoomHook(0x600351f383D2Afc8f2f97Ff289a6f02F8e3a68CC);
    address constant POOL_MANAGER = 0xd2E9B125AA80F61C39f458547B1BF5aFA2b412c9;
    address constant WALLET_CAP = 0xe9bDd7362326625153fb1df541E04D4081bBcF45;
    address constant VERIFIED_ONLY = 0x0f52da970834c4775d11a4Cde724c9d3943B18DD;

    /// @dev GTA VI: no modules, the whole fee split to its creator.
    address constant PLAIN = 0x95caD852F8F7452C253Bc0A4c0D0FE6EB86a6b93;
    /// @dev KOREAN STANDARD: 99% of the creator's split to holders, so a holder-reward token.
    address constant HOLDERS = 0xda2d0643396dF6897382b13F9Ad1a89f932401E5;
    /// @dev Moon Jar: ExitClock and SideFee, so a sale pays an extra on top of the fee.
    address constant EXIT_CLOCK = 0x4C6F44DE77d27b32508F0943e1377b6dF52e10ef;
    /// @dev A Gama.win token: not Soom's.
    address constant FOREIGN = 0x7998426Da4Bb63b1Dd5EF169C6af31E403579100;

    bytes32 constant SWAP_TOPIC = keccak256("Swap(address,address,bool,uint256,uint256,uint256,uint256,uint160)");
    bytes4 constant BEFORE_SWAP = bytes4(
        keccak256("beforeSwap(address,(address,address,uint24,int24,address),(bool,int256,uint160),bytes)")
    );
    bytes4 constant AFTER_SWAP = bytes4(
        keccak256("afterSwap(address,(address,address,uint24,int24,address),(bool,int256,uint160),int256,bytes)")
    );

    address constant TRADER = address(0x7AD3);
    address constant OTHER_TRADER = address(0x7AD4);
    address constant ATTACKER = address(0xBAD1);
    address constant CREATOR = address(0xC0FFEE);

    uint256 deadline;
    /// @dev Read once in `setUp`, so building an order makes no call that a prank would land on.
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
        vm.deal(TRADER, 100 ether);
        vm.deal(OTHER_TRADER, 100 ether);
        buyFeeBps = ROUTER.buyFeeBps();
        sellFeeBps = ROUTER.sellFeeBps();
        vm.startPrank(ROUTER.owner());
        LaunchVenueFns.registerSoom(ROUTER, SOOM_ROUTER);
        vm.stopPrank();
    }

    // --- helpers -----------------------------------------------------------

    function _buyData(address token, address recipient) internal view returns (bytes memory) {
        return abi.encodeCall(ISoomRouter.buy, (token, 1, recipient, deadline));
    }

    function _sellData(address token, uint256 amount, address recipient) internal view returns (bytes memory) {
        return abi.encodeCall(ISoomRouter.sell, (token, amount, 1, recipient, deadline));
    }

    function _order(address token, bytes memory data) internal view returns (LeviosaLaunchRouter.BuyOrder memory) {
        return LeviosaLaunchRouter.BuyOrder({
            venue: SOOM_ROUTER,
            curveFactory: address(0),
            token: token,
            minTokensOut: 1,
            maxFeeBps: buyFeeBps,
            deadline: deadline,
            data: data
        });
    }

    function _sale(address token, uint256 amount, bytes memory data)
        internal
        view
        returns (LeviosaLaunchRouter.SellOrder memory)
    {
        return LeviosaLaunchRouter.SellOrder({
            venue: SOOM_ROUTER,
            curveFactory: address(0),
            token: token,
            amount: amount,
            minEthOut: 1,
            maxFeeBps: sellFeeBps,
            deadline: deadline,
            data: data
        });
    }

    function _buy(string memory label, address trader, address token, uint256 ethIn) internal returns (uint256 tokensOut) {
        LeviosaLaunchRouter.BuyOrder memory order = _order(token, _buyData(token, trader));
        uint256 treasuryBefore = ROUTER.treasury().balance;
        uint256 ethBefore = trader.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(trader);
        vm.prank(trader);
        (tokensOut,) = ROUTER.buy{value: ethIn}(order);
        console2.log(label, "bought", tokensOut);
        assertGt(tokensOut, 0, "no tokens");
        assertEq(IERC20(token).balanceOf(trader) - balanceBefore, tokensOut, "tokens");
        assertEq(ROUTER.treasury().balance - treasuryBefore, (ethIn * buyFeeBps) / 10_000, "fee");
        assertEq(ethBefore - trader.balance, ethIn, "spent");
        _assertNothingHeld(token);
    }

    function _sell(string memory label, address token, uint256 amount) internal returns (uint256 ethOut) {
        uint256 ethBefore = TRADER.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(TRADER);
        vm.startPrank(TRADER);
        IERC20(token).approve(address(ROUTER), amount);
        (ethOut,) = ROUTER.sell(_sale(token, amount, _sellData(token, amount, address(ROUTER))));
        vm.stopPrank();
        console2.log(label, "sold for wei", ethOut);
        assertGt(ethOut, 0, "no ETH back");
        assertEq(TRADER.balance - ethBefore, ethOut, "paid");
        assertEq(balanceBefore - IERC20(token).balanceOf(TRADER), amount, "tokens left");
        assertEq(IERC20(token).allowance(address(ROUTER), SOOM_ROUTER), 0, "venue kept an allowance");
        _assertNothingHeld(token);
    }

    function _assertNothingHeld(address token) internal view {
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
        assertEq(SOOM_ROUTER.balance, 0, "soom router kept ETH");
        assertEq(IERC20(token).balanceOf(SOOM_ROUTER), 0, "soom router kept tokens");
    }

    /// @dev The hook's `Swap` log in the last recorded batch: who it names, and the fee in bps of the trader's ETH.
    function _lastSwap() internal view returns (address trader, uint256 feeBps) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            Vm.Log memory entry = logs[i - 1];
            if (entry.emitter != address(HOOK) || entry.topics[0] != SWAP_TOPIC) continue;
            trader = address(uint160(uint256(entry.topics[2])));
            (bool isBuy, uint256 ethAmount,, uint256 fee,,) =
                abi.decode(entry.data, (bool, uint256, uint256, uint256, uint256, uint160));
            // A buy reports the ETH paid in, fee included; a sale what it paid out, after it.
            feeBps = (fee * 10_000) / (isBuy ? ethAmount : ethAmount + fee);
            return (trader, feeBps);
        }
        revert("no Swap logged");
    }

    /// @dev A fresh launch on config 0, its fee to its creator, with the modules given.
    function _launch(SoomModuleInit[] memory modules) internal returns (address token) {
        SoomLaunchParams memory p;
        p.name = "Leviosa Fork";
        p.symbol = "LFORK";
        p.feeBps = 100;
        p.split = SoomFeeSplit({creator: 10_000, holders: 0, burn: 0});
        p.modules = modules;
        p.salt = keccak256("leviosa fork");
        bytes32 terms = FACTORY.previewTerms(0);
        vm.prank(CREATOR);
        (token,) = FACTORY.launch(p, 0, terms);
        // Past the opening seconds, whose snipe tax halves every second.
        vm.warp(block.timestamp + 30);
        deadline = block.timestamp + 1 hours;
    }

    function _module(address module, bytes memory settings) internal pure returns (SoomModuleInit[] memory modules) {
        modules = new SoomModuleInit[](1);
        modules[0] = SoomModuleInit({module: module, settings: settings});
    }

    function _hookRefusal(bytes4 callback, address module, bytes memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(
            LeviosaLaunchRouter.VenueCallFailed.selector,
            abi.encodeWithSignature(
                "WrappedError(address,bytes4,bytes,bytes)",
                address(HOOK),
                callback,
                abi.encodeWithSignature("ModuleRefused(address,bytes)", module, reason),
                abi.encodeWithSignature("HookCallFailed()")
            )
        );
    }

    // --- routes ------------------------------------------------------------

    function test_roundTrip() public forked {
        uint256 bought = _buy("soom", TRADER, PLAIN, ETH_IN);
        _sell("soom", PLAIN, bought);
    }

    function test_partialSale() public forked {
        uint256 bought = _buy("soom", TRADER, PLAIN, ETH_IN);
        _sell("soom half", PLAIN, bought / 2);
        _sell("soom rest", PLAIN, IERC20(PLAIN).balanceOf(TRADER));
    }

    /// @dev Bought tokens land in the wallet, which earns holder rewards; the router holds none between trades.
    function test_holderRewardTokenRoundTrip() public forked {
        uint256 bought = _buy("soom holders", TRADER, HOLDERS, ETH_IN);
        _sell("soom holders", HOLDERS, bought);
        console2.log("router's holder rewards", ISoomHolderToken(HOLDERS).rewardsOf(address(ROUTER)));
    }

    /// @dev The hook charges the launch's fee in ETH, and on a sale whatever its exit clock adds.
    function test_feesMatchTheTermsTheSdkReads() public forked {
        (uint256 feeBps, uint256 buyExtra,,) = HOOK.tradeTerms(EXIT_CLOCK, address(ROUTER), true);
        (, uint256 sellExtra,,) = HOOK.tradeTerms(EXIT_CLOCK, address(ROUTER), false);
        console2.log("fee, buy extra, sell extra", feeBps, buyExtra, sellExtra);
        assertGt(sellExtra, 0, "no exit clock");

        vm.recordLogs();
        uint256 bought = _buy("moon jar", TRADER, EXIT_CLOCK, ETH_IN);
        (, uint256 buyBps) = _lastSwap();
        assertApproxEqAbs(buyBps, feeBps + buyExtra, 1, "buy fee");

        vm.recordLogs();
        _sell("moon jar", EXIT_CLOCK, bought);
        (, uint256 sellBps) = _lastSwap();
        assertApproxEqAbs(sellBps, feeBps + sellExtra, 1, "sale fee");
    }

    /// @dev Soom names the wallet only for its own router. Through ours, every Leviosa
    ///      wallet is one trader to the hook and its modules: the router.
    function test_hookNamesTheRouterAsTheTrader() public forked {
        vm.recordLogs();
        _buy("soom", TRADER, PLAIN, ETH_IN);
        (address trader,) = _lastSwap();
        assertEq(trader, address(ROUTER), "trader");
    }

    /// @dev A verified-only gate refuses the router, which Dojang has not verified.
    function test_verifiedOnlyLaunchRefusesTheRouter() public forked {
        address token = _launch(_module(VERIFIED_ONLY, abi.encode(uint32(1 hours))));
        (,,, address refusedBy) = HOOK.tradeTerms(token, address(ROUTER), true);
        assertEq(refusedBy, VERIFIED_ONLY, "terms do not show the refusal");

        uint256 ethBefore = TRADER.balance;
        vm.expectRevert(
            _hookRefusal(BEFORE_SWAP, VERIFIED_ONLY, abi.encodeWithSignature("NotVerified(address)", address(ROUTER)))
        );
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(_order(token, _buyData(token, TRADER)));
        assertEq(TRADER.balance, ethBefore, "trader charged");
    }

    /// @dev A wallet cap counts the router, so every wallet behind it shares one cap,
    ///      while each wallet trading through Soom's own router has its own.
    function test_walletCapIsSharedByEveryWalletBehindTheRouter() public forked {
        // 0.1% of the supply for an hour: a million tokens, about 0.00001 ETH at the opening price.
        address token = _launch(_module(WALLET_CAP, abi.encode(uint16(10), uint32(1 hours))));
        uint256 ethIn = 0.000007 ether;
        uint256 first = _buy("capped", TRADER, token, ethIn);
        assertLt(first, 1_000_000 ether, "first buy over the cap");

        // A different wallet, the same router: over the one shared cap.
        uint256 room = 1_000_000 ether - first;
        vm.expectRevert(
            _hookRefusal(
                AFTER_SWAP, WALLET_CAP, abi.encodeWithSignature("CapExceeded(address,uint256)", address(ROUTER), room)
            )
        );
        vm.prank(OTHER_TRADER);
        ROUTER.buy{value: ethIn}(_order(token, _buyData(token, OTHER_TRADER)));

        // The same wallet straight through Soom's router is a trader of its own.
        vm.prank(OTHER_TRADER);
        uint256 direct = ISoomRouter(SOOM_ROUTER).buy{value: ethIn}(token, 1, OTHER_TRADER, deadline);
        assertGt(direct, 0, "direct buy refused");
    }

    // --- attacks -----------------------------------------------------------

    function test_attack_aBuyPayingSomeoneElseIsRefused() public forked {
        LeviosaLaunchRouter.BuyOrder memory order = _order(PLAIN, _buyData(PLAIN, ATTACKER));
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector, ISoomRouter.buy.selector, uint256(uint160(ATTACKER))
            )
        );
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(order);
    }

    function test_attack_aSalePayingAnyoneButTheRouterIsRefused() public forked {
        uint256 bought = _buy("soom", TRADER, PLAIN, ETH_IN);
        vm.startPrank(TRADER);
        IERC20(PLAIN).approve(address(ROUTER), bought);
        // Not even the seller: the router measures the proceeds and the fee on its own balance.
        for (uint256 i; i < 2; i++) {
            address payee = i == 0 ? ATTACKER : TRADER;
            vm.expectRevert(
                abi.encodeWithSelector(
                    LeviosaLaunchRouter.RecipientNotAllowed.selector, ISoomRouter.sell.selector, uint256(uint160(payee))
                )
            );
            ROUTER.sell(_sale(PLAIN, bought, _sellData(PLAIN, bought, payee)));
        }
        vm.stopPrank();
    }

    function test_attack_sellWithPermitIsNotForwarded() public forked {
        bytes memory data = abi.encodeCall(
            ISoomRouter.sellWithPermit, (PLAIN, 1 ether, 1, address(ROUTER), deadline, 27, bytes32(0), bytes32(0))
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.VenueFnNotAllowed.selector, SOOM_ROUTER, ISoomRouter.sellWithPermit.selector
            )
        );
        vm.prank(TRADER);
        ROUTER.sell(_sale(PLAIN, 1 ether, data));
    }

    /// @dev Soom's router trades only Soom's own launches.
    function test_aTokenSoomNeverLaunchedIsRefused() public forked {
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaLaunchRouter.VenueCallFailed.selector, abi.encodeWithSignature("UnknownLaunch()"))
        );
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(_order(FOREIGN, _buyData(FOREIGN, TRADER)));
    }
}
