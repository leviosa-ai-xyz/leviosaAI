// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {LeviosaInfinityAdapter} from "../src/launchpad/LeviosaInfinityAdapter.sol";
import {LeviosaAmmoraAdapter} from "../src/launchpad/LeviosaAmmoraAdapter.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Adds Giwater and Ammora to the live router, with no redeploy of it.
/// @dev Deploys the two adapters the router forwards to and lists them. Both
///      trade through the router, whose place on the policy registry already
///      covers them. A rerun deploys fresh adapters: put the addresses it logs
///      into `launchpads.91342.json` as `giwater.adapter` and `ammora.adapter`.
///
///        forge script script/AddDexVenues.s.sol --rpc-url giwa --broadcast --slow
contract AddDexVenues is Script {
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

        address weth = vm.parseJsonAddress(pads, ".weth");
        address vault = vm.parseJsonAddress(pads, ".launchpads.giwater.vault");
        address poolManager = vm.parseJsonAddress(pads, ".launchpads.giwater.poolManager");
        address ammoraFactory = vm.parseJsonAddress(pads, ".launchpads.ammora.factory");
        address ammoraRouter = vm.parseJsonAddress(pads, ".launchpads.ammora.dexRouter");

        console2.log("router", address(router));
        vm.startBroadcast(pk);
        LeviosaInfinityAdapter giwater = new LeviosaInfinityAdapter(vault, poolManager, weth);
        LeviosaAmmoraAdapter ammora = new LeviosaAmmoraAdapter(ammoraFactory, weth);
        LaunchVenueFns.registerGiwater(router, address(giwater));
        LaunchVenueFns.registerAmmora(router, address(ammora), ammoraRouter);
        vm.stopBroadcast();

        console2.log("giwater.adapter", address(giwater));
        console2.log("ammora.adapter", address(ammora));
        require(router.venues(address(giwater)) && router.venues(address(ammora)), "adapter not listed");
        require(router.venues(ammoraRouter), "router not listed");
    }
}
