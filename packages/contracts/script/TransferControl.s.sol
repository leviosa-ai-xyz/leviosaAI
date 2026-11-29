// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @notice Moves every owner role to a multisig before mainnet. On testnet they all
///         sit on one EOA, the same one that relays.
/// @dev Every one of them moves in two steps, so the Safe must call
///      `acceptOwnership` on each before anything has changed. An oracle that a
///      price keeper owns is handed over with the keeper's `reclaimOracle`.
///
///        SAFE=0x… forge script script/TransferControl.s.sol --rpc-url <rpc> --broadcast --slow
///
///      Reads `deployments/<chainId>.json`.
contract TransferControl is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address safe = vm.envAddress("SAFE");
        require(safe.code.length != 0, "SAFE holds no code");

        string memory manifest = vm.readFile(string.concat("./deployments/", vm.toString(block.chainid), ".json"));

        vm.startBroadcast(pk);
        Ownable2Step(vm.parseJsonAddress(manifest, ".launchRouter")).transferOwnership(safe);
        Ownable2Step(vm.parseJsonAddress(manifest, ".feeVault")).transferOwnership(safe);
        Ownable2Step(vm.parseJsonAddress(manifest, ".policyRegistry")).transferOwnership(safe);
        Ownable2Step(vm.parseJsonAddress(manifest, ".sessionScope")).transferOwnership(safe);
        Ownable2Step(vm.parseJsonAddress(manifest, ".krwOracle")).transferOwnership(safe);
        vm.stopBroadcast();

        console2.log("pending for", safe);
    }
}
