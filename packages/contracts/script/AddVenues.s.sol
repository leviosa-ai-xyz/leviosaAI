// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds GamaLaunchpad and Naruswap to the live router, with no redeploy.
/// @dev Both trade through the router, whose place on the policy registry already
///      covers them, so this touches the router and nothing else. Safe to rerun.
///
///        forge script script/AddVenues.s.sol --rpc-url giwa --broadcast --slow
contract AddVenues is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);

        string memory pads = vm.readFile(LAUNCHPADS);
        LeviosaLaunchRouter router =
            LeviosaLaunchRouter(payable(vm.parseJsonAddress(vm.readFile(MANIFEST), ".launchRouter")));
        require(router.owner() == deployer, "deployer does not own the router");

        address[] memory gamaLaunchpads = vm.parseJsonAddressArray(pads, ".launchpads.gamalaunchpad.launchpads");
        address gamaRouter = vm.parseJsonAddress(pads, ".launchpads.gamalaunchpad.dexRouter");
        address naruRouter = vm.parseJsonAddress(pads, ".launchpads.naruswap.dexRouter");

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LaunchVenueFns.registerGamaLaunchpad(router, gamaLaunchpads, gamaRouter);
        LaunchVenueFns.registerNaruswap(router, naruRouter);
        vm.stopBroadcast();

        for (uint256 i; i < gamaLaunchpads.length; ++i) {
            require(router.venues(gamaLaunchpads[i]), "launchpad not listed");
        }
        require(router.venues(gamaRouter) && router.venues(naruRouter), "router not listed");
    }
}
