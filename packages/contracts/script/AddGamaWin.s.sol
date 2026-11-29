// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds Gama.win to the live router, with no redeploy of it.
/// @dev Lists Gama.win's own trade router and nothing else. It trades through
///      the router, whose place on the policy registry already covers it, so
///      nothing is deployed. Safe to rerun.
///
///        forge script script/AddGamaWin.s.sol --rpc-url giwa --broadcast --slow
contract AddGamaWin is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == vm.addr(pk), "deployer does not own the router");
        address tradeRouter = vm.parseJsonAddress(vm.readFile(LAUNCHPADS), ".launchpads.gamawin.tradeRouter");

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LaunchVenueFns.registerGamaWin(router, tradeRouter);
        vm.stopBroadcast();

        require(router.venues(tradeRouter), "trade router not listed");
        console2.log("gamawin.tradeRouter", tradeRouter);
    }
}
