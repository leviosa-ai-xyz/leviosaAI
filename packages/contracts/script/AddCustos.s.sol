// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds Custos to the live router, with no redeploy of it.
/// @dev Lists the one launchpad contract and its two trades, both of which pay
///      their caller. Nothing is deployed, and the policy registry already covers
///      the router. Safe to rerun.
///
///        forge script script/AddCustos.s.sol --rpc-url giwa --broadcast --slow
contract AddCustos is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == vm.addr(pk), "deployer does not own the router");
        address launchpad = vm.parseJsonAddress(vm.readFile(LAUNCHPADS), ".launchpads.custos.launchpad");

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LaunchVenueFns.registerCustos(router, launchpad);
        vm.stopBroadcast();

        require(router.venues(launchpad), "launchpad not listed");
        console2.log("custos.launchpad", launchpad);
    }
}
