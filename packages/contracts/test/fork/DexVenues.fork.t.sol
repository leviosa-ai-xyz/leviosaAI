// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaLaunchRouter} from "../../src/launchpad/LeviosaLaunchRouter.sol";
import {LeviosaInfinityAdapter, PoolKey} from "../../src/launchpad/LeviosaInfinityAdapter.sol";
import {LeviosaAmmoraAdapter} from "../../src/launchpad/LeviosaAmmoraAdapter.sol";
import {LaunchVenueFns} from "../../script/LaunchVenueFns.sol";

interface IAmmoraNativeRouter {
    function swapPoolExactInNative(
        address pool,
        uint256 minimumAmountOut,
        address recipient,
        uint256 deadline,
        address referrer
    ) external payable returns (uint256 amountOut);
    function swapPoolExactInForNative(
        address pool,
        address tokenIn,
        uint256 amountIn,
        uint256 minimumNativeOut,
        address recipient,
        uint256 deadline,
        address referrer
    ) external returns (uint256 nativeOut);
}

/// @notice Giwater and Ammora through the router that is live today, on a GIWA
///         Sepolia fork, registered exactly as `AddDexVenues.s.sol` broadcasts.
/// @dev Skipped unless forked. Run as `LaunchVenues.fork.t.sol` describes.
contract DexVenuesForkTest is Test {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant ETH_IN = 0.001 ether;

    address constant WETH = 0x4200000000000000000000000000000000000006;
    LeviosaLaunchRouter constant ROUTER = LeviosaLaunchRouter(payable(0x1bca49D0bf659042bBc7Cd708910bf1BF6261482));
    address constant TRADER = address(0x7AD3);
    address constant ATTACKER = address(0xBAD1);

    address constant INFINITY_VAULT = 0xC296E1D77624BF021B6e2677b062d55e70b69Ac7;
    address constant CL_POOL_MANAGER = 0x1B24bDE0c2b7fd77450A48C4f4b5db0eA4AD6bDc;
    address constant AMMORA_FACTORY = 0x35353a2Dab7426EcCAe6f5FB267702a542ab68fA;
    address constant AMMORA_ROUTER = 0xade9E6dEF440E05640ed07c4a701C238B9FB66a8;
    /// @dev The only router that trades the pools Ammora opened itself.
    address constant AMMORA_MAIN_ROUTER = 0x4FC91b90087288520A7bB4aA7Ab5441bb4E9C496;

    // Live tokens, one per route.
    address constant GIWATER_NATIVE_TOKEN = 0x410432915aB0c6BA27d3B4A86B1E01b62942219F;
    address constant GIWATER_WETH_TOKEN = 0xCefC6df9399dbb97931a1765c5E584707D095Eac;
    /// @dev Sorts below WETH, so ETH is `currency1` of its pool.
    address constant GIWATER_USDC = 0xC7aA29e2FcB71c6396650F8Cc76dDA20714A5814;
    address constant AMMORA_CURVE_TOKEN = 0x72212091C0f096014252dcAF3Dad4821DFF9144A;
    address constant AMMORA_CURVE = 0xCD3CDb830Fe30293684831a7fEda00915D607Ec7;
    address constant AMMORA_POOL_TOKEN = 0xd034C409Aa90D396D987d6718e723b4962852Ac6;
    address constant AMMORA_POOL = 0x253c3E5519eD19A1b0eDA86Ce7676FA973157830;
    /// @dev Migrated to a concentrated pool, where the one above compounds.
    address constant AMMORA_CONCENTRATED_TOKEN = 0xFb14583e9806c100FA8425966e9BbeAe9423C7aA;
    address constant AMMORA_CONCENTRATED_POOL = 0xDEbCD41E7615299F3861A1109F5C1E7f8ef632ad;
    /// @dev Ammora's own token, six decimals, against WETH in a pool Ammora opened.
    address constant TAMM = 0x10B3Cc2fc981277Ada576891CF649D0ABA768B06;
    address constant TAMM_POOL = 0x1EF92A6a9BB4bBed2b385Dd5E688F88e7965BCf8;

    LeviosaInfinityAdapter adapter;
    LeviosaAmmoraAdapter ammora;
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

        adapter = new LeviosaInfinityAdapter(INFINITY_VAULT, CL_POOL_MANAGER, WETH);
        ammora = new LeviosaAmmoraAdapter(AMMORA_FACTORY, WETH);
        vm.startPrank(ROUTER.owner());
        LaunchVenueFns.registerGiwater(ROUTER, address(adapter));
        LaunchVenueFns.registerAmmora(ROUTER, address(ammora), AMMORA_ROUTER);
        LaunchVenueFns.registerAmmoraRouter(ROUTER, AMMORA_MAIN_ROUTER);
        vm.stopPrank();
    }

    // --- helpers -----------------------------------------------------------

    function _key(address currency0, address currency1, uint24 fee, uint256 tickSpacing)
        private
        pure
        returns (PoolKey memory)
    {
        return PoolKey({
            currency0: currency0,
            currency1: currency1,
            hooks: address(0),
            poolManager: CL_POOL_MANAGER,
            fee: fee,
            parameters: bytes32(tickSpacing << 16)
        });
    }

    function _buy(string memory label, address venue, address token, bytes memory data)
        private
        returns (uint256 tokensOut)
    {
        return _buy(label, venue, token, ETH_IN, data);
    }

    function _buy(string memory label, address venue, address token, uint256 ethIn, bytes memory data)
        private
        returns (uint256 tokensOut)
    {
        address treasury = ROUTER.treasury();
        uint256 treasuryBefore = treasury.balance;
        uint256 ethBefore = TRADER.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(TRADER);
        uint16 feeBps = ROUTER.buyFeeBps();
        vm.prank(TRADER);
        (tokensOut,) = ROUTER.buy{value: ethIn}(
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
        console2.log(label, "bought", tokensOut);
        assertEq(IERC20(token).balanceOf(TRADER) - balanceBefore, tokensOut, "tokens");
        assertEq(treasury.balance - treasuryBefore, (ethIn * feeBps) / 10_000, "fee");
        assertEq(ethBefore - TRADER.balance, ethIn, "spent");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(token).balanceOf(address(ROUTER)), 0, "router kept tokens");
        assertEq(address(adapter).balance, 0, "adapter kept ETH");
    }

    function _sell(string memory label, address venue, address token, uint256 amount, bytes memory data) private {
        uint256 ethBefore = TRADER.balance;
        uint256 balanceBefore = IERC20(token).balanceOf(TRADER);
        vm.startPrank(TRADER);
        IERC20(token).approve(address(ROUTER), amount);
        (uint256 ethOut,) = ROUTER.sell(_sale(venue, token, amount, data));
        vm.stopPrank();
        console2.log(label, "sold for wei", ethOut);
        assertGt(ethOut, 0, "no ETH back");
        assertEq(TRADER.balance - ethBefore, ethOut, "paid");
        assertEq(balanceBefore - IERC20(token).balanceOf(TRADER), amount, "tokens left");
        assertEq(IERC20(token).allowance(address(ROUTER), venue), 0, "venue kept an allowance");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(IERC20(WETH).balanceOf(address(ROUTER)), 0, "router kept WETH");
        assertEq(IERC20(token).balanceOf(address(adapter)), 0, "adapter kept tokens");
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
            maxFeeBps: ROUTER.sellFeeBps(),
            deadline: deadline,
            data: data
        });
    }

    function _giwaterRoundTrip(string memory label, address token, PoolKey memory key) private {
        uint256 bought =
            _buy(label, address(adapter), token, abi.encodeCall(LeviosaInfinityAdapter.buy, (TRADER, 1, key)));
        _sell(
            label,
            address(adapter),
            token,
            bought,
            abi.encodeCall(LeviosaInfinityAdapter.sell, (address(ROUTER), bought, 1, key))
        );
    }

    // --- routes ------------------------------------------------------------

    function test_giwaterNativePool() public forked {
        _giwaterRoundTrip("giwater native", GIWATER_NATIVE_TOKEN, _key(address(0), GIWATER_NATIVE_TOKEN, 335, 10));
    }

    function test_giwaterWethPool() public forked {
        _giwaterRoundTrip("giwater weth", GIWATER_WETH_TOKEN, _key(WETH, GIWATER_WETH_TOKEN, 2011, 60));
    }

    /// @dev Six decimals, and the deepest of its three fee tiers.
    function test_giwaterSixDecimalToken() public forked {
        _giwaterRoundTrip("giwater usdc", GIWATER_USDC, _key(address(0), GIWATER_USDC, 67, 1));
    }

    function test_ammoraCurve() public forked {
        uint256 bought = _buy(
            "ammora curve",
            address(ammora),
            AMMORA_CURVE_TOKEN,
            abi.encodeCall(LeviosaAmmoraAdapter.buy, (TRADER, 1, AMMORA_CURVE))
        );
        _sell(
            "ammora curve",
            address(ammora),
            AMMORA_CURVE_TOKEN,
            bought,
            abi.encodeCall(LeviosaAmmoraAdapter.sell, (address(ROUTER), bought, 1, AMMORA_CURVE))
        );
        assertEq(IERC20(WETH).balanceOf(address(ammora)), 0, "adapter kept WETH");
        assertEq(IERC20(AMMORA_CURVE_TOKEN).balanceOf(address(ammora)), 0, "adapter kept tokens");
    }

    /// @dev More ETH than the curve has left to sell: it fills, and the rest comes back.
    function test_ammoraCurveBuyPastGraduation() public forked {
        vm.deal(TRADER, 10 ether);
        address treasury = ROUTER.treasury();
        uint256 treasuryBefore = treasury.balance;
        uint256 ethBefore = TRADER.balance;
        uint16 feeBps = ROUTER.buyFeeBps();
        vm.prank(TRADER);
        (uint256 tokensOut, uint256 fee) = ROUTER.buy{value: 5 ether}(
            LeviosaLaunchRouter.BuyOrder({
                venue: address(ammora),
                curveFactory: address(0),
                token: AMMORA_CURVE_TOKEN,
                minTokensOut: 1,
                maxFeeBps: feeBps,
                deadline: deadline,
                data: abi.encodeCall(LeviosaAmmoraAdapter.buy, (TRADER, 1, AMMORA_CURVE))
            })
        );
        uint256 spent = ethBefore - TRADER.balance;
        console2.log("ammora past graduation: spent wei", spent, "tokens", tokensOut);
        assertGt(tokensOut, 0, "no tokens");
        assertLt(spent, 1 ether, "nothing came back");
        assertEq(treasury.balance - treasuryBefore, fee, "fee");
        assertEq(address(ROUTER).balance, 0, "router kept ETH");
        assertEq(address(ammora).balance, 0, "adapter kept ETH");
        assertEq(IERC20(WETH).balanceOf(address(ammora)), 0, "adapter kept WETH");
    }

    function test_ammoraMigratedPool() public forked {
        uint256 bought = _buy(
            "ammora pool",
            AMMORA_ROUTER,
            AMMORA_POOL_TOKEN,
            abi.encodeCall(IAmmoraNativeRouter.swapPoolExactInNative, (AMMORA_POOL, 1, TRADER, deadline, address(0)))
        );
        _sell(
            "ammora pool",
            AMMORA_ROUTER,
            AMMORA_POOL_TOKEN,
            bought,
            abi.encodeCall(
                IAmmoraNativeRouter.swapPoolExactInForNative,
                (AMMORA_POOL, AMMORA_POOL_TOKEN, bought, 1, address(ROUTER), deadline, address(0))
            )
        );
    }

    /// @dev A concentrated pool holds a fraction of a milli-ETH and refuses a
    ///      trade that would push the price out of its range, so this one is small.
    function test_ammoraConcentratedPool() public forked {
        uint256 bought = _buy(
            "ammora concentrated",
            AMMORA_ROUTER,
            AMMORA_CONCENTRATED_TOKEN,
            0.00001 ether,
            abi.encodeCall(
                IAmmoraNativeRouter.swapPoolExactInNative,
                (AMMORA_CONCENTRATED_POOL, 1, TRADER, deadline, address(0))
            )
        );
        _sell(
            "ammora concentrated",
            AMMORA_ROUTER,
            AMMORA_CONCENTRATED_TOKEN,
            bought,
            abi.encodeCall(
                IAmmoraNativeRouter.swapPoolExactInForNative,
                (AMMORA_CONCENTRATED_POOL, AMMORA_CONCENTRATED_TOKEN, bought, 1, address(ROUTER), deadline, address(0))
            )
        );
    }

    /// @dev Deep enough for a whole ETH, and only the main router will trade it.
    function test_ammoraMainPool() public forked {
        uint256 bought = _buy(
            "ammora main pool",
            AMMORA_MAIN_ROUTER,
            TAMM,
            1 ether,
            abi.encodeCall(IAmmoraNativeRouter.swapPoolExactInNative, (TAMM_POOL, 1, TRADER, deadline, address(0)))
        );
        _sell(
            "ammora main pool",
            AMMORA_MAIN_ROUTER,
            TAMM,
            bought,
            abi.encodeCall(
                IAmmoraNativeRouter.swapPoolExactInForNative,
                (TAMM_POOL, TAMM, bought, 1, address(ROUTER), deadline, address(0))
            )
        );
    }

    // --- attacks -----------------------------------------------------------

    function test_attack_giwaterSaleCannotPayAThirdParty() public forked {
        PoolKey memory key = _key(address(0), GIWATER_NATIVE_TOKEN, 335, 10);
        uint256 bought = _buy(
            "giwater", address(adapter), GIWATER_NATIVE_TOKEN, abi.encodeCall(LeviosaInfinityAdapter.buy, (TRADER, 1, key))
        );
        bytes memory data = abi.encodeCall(LeviosaInfinityAdapter.sell, (ATTACKER, bought, 1, key));
        LeviosaLaunchRouter.SellOrder memory order = _sale(address(adapter), GIWATER_NATIVE_TOKEN, bought, data);

        vm.startPrank(TRADER);
        IERC20(GIWATER_NATIVE_TOKEN).approve(address(ROUTER), bought);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                LeviosaInfinityAdapter.sell.selector,
                uint256(uint160(ATTACKER))
            )
        );
        ROUTER.sell(order);
        vm.stopPrank();
    }

    function test_attack_ammoraSaleCannotPayAThirdParty() public forked {
        bytes memory data = abi.encodeCall(LeviosaAmmoraAdapter.sell, (ATTACKER, 1 ether, 1, AMMORA_CURVE));
        LeviosaLaunchRouter.SellOrder memory order = _sale(address(ammora), AMMORA_CURVE_TOKEN, 1 ether, data);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                LeviosaAmmoraAdapter.sell.selector,
                uint256(uint160(ATTACKER))
            )
        );
        vm.prank(TRADER);
        ROUTER.sell(order);

        data = abi.encodeCall(
            IAmmoraNativeRouter.swapPoolExactInForNative,
            (AMMORA_POOL, AMMORA_POOL_TOKEN, 1 ether, 1, ATTACKER, deadline, address(0))
        );
        order = _sale(AMMORA_ROUTER, AMMORA_POOL_TOKEN, 1 ether, data);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                IAmmoraNativeRouter.swapPoolExactInForNative.selector,
                uint256(uint160(ATTACKER))
            )
        );
        vm.prank(TRADER);
        ROUTER.sell(order);
    }

    function test_attack_ammoraMainSaleCannotPayAThirdParty() public forked {
        bytes memory data = abi.encodeCall(
            IAmmoraNativeRouter.swapPoolExactInForNative, (TAMM_POOL, TAMM, 1e6, 1, ATTACKER, deadline, address(0))
        );
        LeviosaLaunchRouter.SellOrder memory order = _sale(AMMORA_MAIN_ROUTER, TAMM, 1e6, data);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                IAmmoraNativeRouter.swapPoolExactInForNative.selector,
                uint256(uint160(ATTACKER))
            )
        );
        vm.prank(TRADER);
        ROUTER.sell(order);

        // A buy names its recipient too, and it must be the wallet.
        LeviosaLaunchRouter.BuyOrder memory buy = LeviosaLaunchRouter.BuyOrder({
            venue: AMMORA_MAIN_ROUTER,
            curveFactory: address(0),
            token: TAMM,
            minTokensOut: 0,
            maxFeeBps: ROUTER.buyFeeBps(),
            deadline: deadline,
            data: abi.encodeCall(IAmmoraNativeRouter.swapPoolExactInNative, (TAMM_POOL, 1, ATTACKER, deadline, address(0)))
        });
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaLaunchRouter.RecipientNotAllowed.selector,
                IAmmoraNativeRouter.swapPoolExactInNative.selector,
                uint256(uint160(ATTACKER))
            )
        );
        vm.prank(TRADER);
        ROUTER.buy{value: ETH_IN}(buy);
    }

    /// @dev The adapter approves its target, so the target must be a curve Ammora launched.
    function test_attack_ammoraAdapterRefusesAStrangerAsCurve() public forked {
        vm.expectRevert(abi.encodeWithSelector(LeviosaAmmoraAdapter.NotACurve.selector, ATTACKER));
        vm.prank(TRADER);
        ammora.buy{value: ETH_IN}(TRADER, 1, ATTACKER);
    }

    /// @dev The adapter spends its caller's allowance and nobody else's.
    function test_attack_adapterCannotSpendAnotherWallet() public forked {
        PoolKey memory key = _key(address(0), GIWATER_NATIVE_TOKEN, 335, 10);
        uint256 bought = _buy(
            "giwater", address(adapter), GIWATER_NATIVE_TOKEN, abi.encodeCall(LeviosaInfinityAdapter.buy, (TRADER, 1, key))
        );
        vm.prank(TRADER);
        IERC20(GIWATER_NATIVE_TOKEN).approve(address(adapter), bought);

        vm.prank(ATTACKER);
        vm.expectRevert();
        adapter.sell(ATTACKER, bought, 1, key);
        assertEq(IERC20(GIWATER_NATIVE_TOKEN).balanceOf(TRADER), bought, "tokens moved");
    }

    function test_attack_adapterCallbackIsTheVaultsAlone() public forked {
        vm.expectRevert(LeviosaInfinityAdapter.NotVault.selector);
        adapter.lockAcquired("");
    }

    function test_adapterRefusesAPoolWithoutEth() public forked {
        PoolKey memory key = _key(GIWATER_USDC, GIWATER_WETH_TOKEN, 335, 10);
        vm.expectRevert(LeviosaInfinityAdapter.NotAnEthPool.selector);
        vm.prank(TRADER);
        adapter.buy{value: ETH_IN}(TRADER, 1, key);
    }
}
