// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds GAMA's newer GamaLaunchpad contracts (gamatiles.com) to the live
///         router, with no redeploy of it.
/// @dev GAMA moved its launchpad to gamatiles.com and launched from five more
///      contracts after the two the router lists: the current one and four it
///      calls legacy, whose tokens still trade. They keep the first two's
///      `buy(address,uint256)` and `sell(address,uint256,uint256)`, and keep
///      trading graduated tokens themselves: those tokens refuse the plain V2
///      route. Safe to rerun.
///
///        forge script script/AddGamaTiles.s.sol --rpc-url giwa --broadcast --slow
contract AddGamaTiles is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == vm.addr(pk), "deployer does not own the router");
        string memory launchpads = vm.readFile(LAUNCHPADS);
        address[] memory all = vm.parseJsonAddressArray(launchpads, ".launchpads.gamalaunchpad.launchpads");
        address dexRouter = vm.parseJsonAddress(launchpads, ".launchpads.gamalaunchpad.dexRouter");

        // Only what the router does not list yet: every listing is a transaction.
        uint256 missing;
        for (uint256 i; i < all.length; ++i) {
            if (!router.venues(all[i])) ++missing;
        }
        address[] memory added = new address[](missing);
        for ((uint256 i, uint256 j) = (0, 0); i < all.length; ++i) {
            if (!router.venues(all[i])) added[j++] = all[i];
        }
        console2.log("router", address(router));
        console2.log("launchpads to list", missing);
        if (missing == 0) return;

        vm.startBroadcast(pk);
        LaunchVenueFns.registerGamaLaunchpad(router, added, dexRouter);
        vm.stopBroadcast();

        for (uint256 i; i < added.length; ++i) {
            require(router.venues(added[i]), "launchpad not listed");
            console2.log("listed", added[i]);
        }
    }
}
