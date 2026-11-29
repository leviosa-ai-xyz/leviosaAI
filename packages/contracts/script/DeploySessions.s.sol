// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {LeviosaFeeVault} from "../src/launchpad/LeviosaFeeVault.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";

/// @notice Puts automated trading on GIWA Sepolia: a delegate with session keys,
///         the list of what those keys may call, and a vault in front of the
///         treasury that pays referrers and cashback.
/// @dev Reuses the policy registry and the router. Accounts pick the new delegate
///      up the same way they picked up the last one, with a new 7702 authorization.
///
///        REWARDS_SIGNER=0x… forge script script/DeploySessions.s.sol --rpc-url giwa --broadcast --slow
///
///      Optional: REWARDS_PAYOUT_CAP (0.05 ether), the most a stolen signer can
///      take out of the vault in a day.
contract DeploySessions is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";
    uint256 constant DEFAULT_PAYOUT_CAP = 0.05 ether;

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address rewardsSigner = vm.envAddress("REWARDS_SIGNER");
        uint256 payoutCap = vm.envOr("REWARDS_PAYOUT_CAP", DEFAULT_PAYOUT_CAP);

        string memory manifest = vm.readFile(MANIFEST);
        string memory pads = vm.readFile(LAUNCHPADS);
        LeviosaLaunchRouter router = LeviosaLaunchRouter(payable(vm.parseJsonAddress(manifest, ".launchRouter")));
        PolicyRegistry policy = PolicyRegistry(vm.parseJsonAddress(manifest, ".policyRegistry"));
        address previousDelegate = vm.parseJsonAddress(manifest, ".delegate");
        require(router.owner() == deployer, "deployer does not own the router");

        vm.startBroadcast(pk);

        SessionScope scope = new SessionScope(deployer);
        _listTradingCalls(scope, router, pads);
        LeviosaDelegate delegate = new LeviosaDelegate(policy, scope);
        LeviosaFeeVault vault = new LeviosaFeeVault(deployer, rewardsSigner, payoutCap);
        router.setTreasury(address(vault));

        vm.stopBroadcast();

        console2.log("delegate", address(delegate));
        console2.log("sessionScope", address(scope));
        console2.log("feeVault", address(vault));

        // A dry run predicts addresses that will never exist.
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return;

        string memory o = "deployment";
        vm.serializeJson(o, manifest);
        vm.serializeAddress(o, "delegateV4", previousDelegate);
        vm.serializeAddress(o, "delegate", address(delegate));
        vm.serializeAddress(o, "sessionScope", address(scope));
        vm.writeJson(vm.serializeAddress(o, "feeVault", address(vault)), MANIFEST);
    }

    /// @dev Trading functions only, and each pays the wallet that called it. The
    ///      three launchpads here lock a token to its curve, so a batch calls them
    ///      directly; everything else goes through the router.
    function _listTradingCalls(SessionScope scope, LeviosaLaunchRouter router, string memory pads) private {
        bytes4[] memory routerCalls = new bytes4[](3);
        routerCalls[0] = LeviosaLaunchRouter.buy.selector;
        routerCalls[1] = LeviosaLaunchRouter.sell.selector;
        routerCalls[2] = LeviosaLaunchRouter.payFee.selector;
        scope.setCalls(address(router), routerCalls, true);

        bytes4[] memory curveCalls = new bytes4[](2);
        curveCalls[0] = bytes4(keccak256("buy(address,uint256)"));
        curveCalls[1] = bytes4(keccak256("sell(address,uint256,uint256)"));
        scope.setCalls(vm.parseJsonAddress(pads, ".launchpads.notus.launchpad"), curveCalls, true);
        scope.setCalls(vm.parseJsonAddress(pads, ".launchpads.giwamarkets.pump"), curveCalls, true);

        bytes4[] memory giwadotfunCalls = new bytes4[](2);
        giwadotfunCalls[0] = bytes4(keccak256("buyTokens(address,uint256)"));
        giwadotfunCalls[1] = bytes4(keccak256("sellTokens(address,uint256,uint256)"));
        scope.setCalls(vm.parseJsonAddress(pads, ".launchpads.giwadotfun.launchpad"), giwadotfunCalls, true);
    }
}
