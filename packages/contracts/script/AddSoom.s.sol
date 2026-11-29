// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds Soom to the live router, with no redeploy of it.
/// @dev Lists Soom's own router and its `buy` and `sell`, each with the word
///      that names who gets paid. Nothing is deployed, and the policy registry
///      already covers the router. Safe to rerun.
///
///        forge script script/AddSoom.s.sol --rpc-url giwa --broadcast --slow
contract AddSoom is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == vm.addr(pk), "deployer does not own the router");
        address soomRouter = vm.parseJsonAddress(vm.readFile(LAUNCHPADS), ".launchpads.soom.router");

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LaunchVenueFns.registerSoom(router, soomRouter);
        vm.stopBroadcast();

        require(router.venues(soomRouter), "soom router not listed");
        console2.log("soom.router", soomRouter);
    }
}
