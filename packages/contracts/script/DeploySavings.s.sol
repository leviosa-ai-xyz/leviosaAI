// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaSavingsVault} from "../legacy/savings/LeviosaSavingsVault.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {MockKRW} from "../src/mocks/MockKRW.sol";

/// @notice Replaces the savings vault in place: deploys, funds the yield
///         reserve, swaps it into the policy allowlist and the manifest.
/// @dev The previous vault is de-listed, so accounts can no longer deposit to
///      it; the manifest keeps it as `savingsVaultV1` for anyone still holding
///      shares (they redeem through a self-call once re-listed by the owner).
///
///        forge script script/DeploySavings.s.sol --rpc-url giwa --broadcast
contract DeploySavings is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    uint256 constant SAVINGS_REWARD_RESERVE = 100_000_000e18;
    string constant MANIFEST = "./deployments/91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);

        string memory manifest = vm.readFile(MANIFEST);
        MockKRW krw = MockKRW(vm.parseJsonAddress(manifest, ".krw"));
        PolicyRegistry policy = PolicyRegistry(vm.parseJsonAddress(manifest, ".policyRegistry"));
        address old = vm.parseJsonAddress(manifest, ".savingsVault");

        vm.startBroadcast(pk);
        LeviosaSavingsVault vault = new LeviosaSavingsVault(IERC20(address(krw)), deployer);
        krw.mint(deployer, SAVINGS_REWARD_RESERVE);
        krw.approve(address(vault), SAVINGS_REWARD_RESERVE);
        vault.fundRewards(SAVINGS_REWARD_RESERVE);
        vault.setRewardRate(SAVINGS_REWARD_RESERVE / 365 days);

        address[] memory krwOnly = new address[](1);
        krwOnly[0] = address(krw);
        policy.setTarget(address(vault), true, krwOnly);
        bytes4[] memory vaultCalls = new bytes4[](2);
        vaultCalls[0] = vault.deposit.selector;
        vaultCalls[1] = vault.redeem.selector;
        policy.setCalls(address(vault), vaultCalls, true);
        policy.setTarget(old, false, new address[](0));
        vm.stopBroadcast();

        vm.writeJson(vm.toString(address(vault)), MANIFEST, ".savingsVault");
        // `writeJson` with a key only replaces existing keys, so the old address
        // is recorded with a second full-document serialize.
        string memory json = vm.readFile(MANIFEST);
        vm.writeJson(_withKey(json, "savingsVaultV1", old), MANIFEST);
        console2.log("savingsVault", address(vault));
    }

    function _withKey(string memory json, string memory key, address value) private pure returns (string memory) {
        bytes memory b = bytes(json);
        // Drop the closing brace and append `,"key":"0x…"}`.
        uint256 end = b.length;
        while (end > 0 && b[end - 1] != "}") end--;
        bytes memory head = new bytes(end - 1);
        for (uint256 i; i < end - 1; ++i) head[i] = b[i];
        return string.concat(string(head), ',"', key, '":"', vm.toString(value), '"}');
    }
}
