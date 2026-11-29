// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds Ammora's main router to the live router, with no redeploy of it.
/// @dev The main router alone trades the pools Ammora opened itself, tAMM's among
///      them. It takes the same two calls as the router migrated curves use, each
///      naming its recipient, and nothing is deployed. Safe to rerun.
///
///        forge script script/AddAmmoraMainRouter.s.sol --rpc-url giwa --broadcast --slow
contract AddAmmoraMainRouter is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == vm.addr(pk), "deployer does not own the router");
        address mainRouter = vm.parseJsonAddress(vm.readFile(LAUNCHPADS), ".launchpads.ammora.mainRouter");

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LaunchVenueFns.registerAmmoraRouter(router, mainRouter);
        vm.stopBroadcast();

        require(router.venues(mainRouter), "main router not listed");
        console2.log("ammora.mainRouter", mainRouter);
    }
}
