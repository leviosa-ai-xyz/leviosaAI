// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

interface IVordaLaunchpad {
    function buy(address token, uint256 minTokensOut, address referrer) external payable returns (uint256);
    function referral() external view returns (address);
    function tokenCount() external view returns (uint256);
    function allTokens(uint256 index) external view returns (address);
    function status(address token) external view returns (uint8);
}

interface IVordaReferral {
    function hasTraded(address user) external view returns (bool);
    function refOf(address user) external view returns (address referrer, uint64 boundAt);
}

/// @notice Adds Vorda to the live router, with no redeploy of it.
/// @dev Lists the launchpad's two curve trades, both of which pay their caller,
///      and the V2 router its graduated tokens trade on. Nothing is deployed, and
///      the policy registry already covers the router.
///
///      Vorda binds a trader to the first referrer it names, for good, and the
///      router is one trader for every wallet. So the router's first Vorda trade
///      is made here: a dust buy that names no referrer, before an order from
///      anyone else can name one. Safe to rerun: a router that has traded is left
///      alone.
///
///        forge script script/AddVorda.s.sol --rpc-url giwa --broadcast --slow
contract AddVorda is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";
    uint8 constant ACTIVE = 1;
    uint256 constant FIRST_TRADE = 0.00001 ether;

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == vm.addr(pk), "deployer does not own the router");
        string memory launchpads = vm.readFile(LAUNCHPADS);
        address launchpad = vm.parseJsonAddress(launchpads, ".launchpads.vorda.launchpad");
        address dexRouter = vm.parseJsonAddress(launchpads, ".launchpads.vorda.dexRouter");
        IVordaReferral referral = IVordaReferral(IVordaLaunchpad(launchpad).referral());
        bool bindable = address(referral) != address(0) && !referral.hasTraded(address(router));

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LaunchVenueFns.registerVorda(router, launchpad, dexRouter);
        if (bindable) _firstTrade(router, launchpad);
        vm.stopBroadcast();

        require(router.venues(launchpad), "launchpad not listed");
        require(router.venues(dexRouter), "dex router not listed");
        console2.log("vorda.launchpad", launchpad);
        console2.log("vorda.dexRouter", dexRouter);
        if (address(referral) != address(0)) {
            (address referrer,) = referral.refOf(address(router));
            // Someone else's order came first. Fills are unchanged; Vorda pays that referrer from its own fee.
            if (referrer != address(0)) console2.log("router already bound to referrer", referrer);
        }
    }

    /// @dev Buys a dust amount of the newest token still on its curve, naming no referrer.
    function _firstTrade(LeviosaLaunchRouter router, address launchpad) private {
        IVordaLaunchpad vorda = IVordaLaunchpad(launchpad);
        address token;
        for (uint256 i = vorda.tokenCount(); i > 0 && token == address(0); --i) {
            address candidate = vorda.allTokens(i - 1);
            if (vorda.status(candidate) == ACTIVE) token = candidate;
        }
        require(token != address(0), "no curve to trade");

        router.buy{value: FIRST_TRADE}(
            LeviosaLaunchRouter.BuyOrder({
                venue: launchpad,
                curveFactory: address(0),
                token: token,
                minTokensOut: 1,
                maxFeeBps: router.buyFeeBps(),
                deadline: block.timestamp + 10 minutes,
                data: abi.encodeCall(IVordaLaunchpad.buy, (token, 1, address(0)))
            })
        );
        console2.log("first trade on", token);
    }
}
