// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {BoundedPriceKeeper} from "../src/policy/BoundedPriceKeeper.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";

/// @notice Hands the oracle to a keeper a server can drive within bounds. A
///         mainnet step: the testnet pools are seeded at the oracle's fixed price,
///         so moving it there would put every demo quote out of line.
/// @dev Runs on the chain named by RPC URL, reading `deployments/<chainId>.json`.
///
///        KEEPER=0x… forge script script/DeployPriceKeeper.s.sol --rpc-url <rpc> --broadcast --slow
///
///      Optional: MAX_MOVE_BPS (300), MAX_DRIFT_BPS (2000, from the last price
///      the owner set), MIN_INTERVAL (300 seconds), MAX_STALENESS (3600 seconds),
///      past which the oracle refuses and spending stops.
contract DeployPriceKeeper is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address owner = vm.addr(pk);
        address keeperKey = vm.envAddress("KEEPER");
        uint16 maxMoveBps = uint16(vm.envOr("MAX_MOVE_BPS", uint256(300)));
        uint16 maxDriftBps = uint16(vm.envOr("MAX_DRIFT_BPS", uint256(2000)));
        uint32 minInterval = uint32(vm.envOr("MIN_INTERVAL", uint256(300)));
        uint64 maxStaleness = uint64(vm.envOr("MAX_STALENESS", uint256(3600)));

        string memory manifest = vm.readFile(string.concat("./deployments/", vm.toString(block.chainid), ".json"));
        KrwOracle oracle = KrwOracle(vm.parseJsonAddress(manifest, ".krwOracle"));
        require(oracle.owner() == owner, "deployer does not own the oracle");

        vm.startBroadcast(pk);
        BoundedPriceKeeper keeper =
            new BoundedPriceKeeper(owner, oracle, keeperKey, maxMoveBps, maxDriftBps, minInterval);
        oracle.setMaxStaleness(maxStaleness);
        oracle.transferOwnership(address(keeper));
        keeper.acceptOracle();
        vm.stopBroadcast();

        console2.log("priceKeeper", address(keeper));
    }
}
