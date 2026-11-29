// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Puts launchpad trading on GIWA Sepolia: the fee router, its venues,
///         and a delegate that lets a launch token approve it.
/// @dev Reuses the policy registry, so limits, lists and step-up carry over.
///      Every launchpad address comes from `deployments/launchpads.<chainId>.json`,
///      so a mainnet launch is a new file and a rerun, not a code change.
///
///        forge script script/DeployLaunchpad.s.sol --rpc-url giwa --broadcast --slow
///
///      Optional: TREASURY (defaults to the deployer), BUY_FEE_BPS (100),
///      SELL_FEE_BPS (0), REUSE_DELEGATE (false: deploy a fresh delegate; true:
///      keep the manifest's, for a router-only upgrade). A router already in the
///      manifest loses its policy access, so only one is live at a time.
contract DeployLaunchpad is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address treasury = vm.envOr("TREASURY", deployer);
        uint16 buyFeeBps = uint16(vm.envOr("BUY_FEE_BPS", uint256(25)));
        uint16 sellFeeBps = uint16(vm.envOr("SELL_FEE_BPS", uint256(25)));
        bool reuseDelegate = vm.envOr("REUSE_DELEGATE", false);

        string memory manifest = vm.readFile(MANIFEST);
        string memory pads = vm.readFile(LAUNCHPADS);
        PolicyRegistry policy = PolicyRegistry(vm.parseJsonAddress(manifest, ".policyRegistry"));
        require(policy.owner() == deployer, "deployer does not own the policy registry");
        address currentDelegate = vm.parseJsonAddress(manifest, ".delegate");
        address previousRouter =
            vm.keyExistsJson(manifest, ".launchRouter") ? vm.parseJsonAddress(manifest, ".launchRouter") : address(0);

        console2.log("deployer", deployer, deployer.balance);
        vm.startBroadcast(pk);

        address delegate = reuseDelegate
            ? currentDelegate
            : address(new LeviosaDelegate(policy, SessionScope(address(0))));
        LeviosaLaunchRouter router = new LeviosaLaunchRouter(
            deployer, treasury, buyFeeBps, sellFeeBps, policy, vm.parseJsonAddress(manifest, ".weth9")
        );
        _configureRouter(router, pads);
        _configurePolicy(policy, manifest, pads, address(router), previousRouter);

        vm.stopBroadcast();

        console2.log("delegate", delegate);
        console2.log("launchRouter", address(router));
        console2.log("treasury", treasury);

        // A dry run predicts addresses that will never exist.
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return;

        string memory o = "deployment";
        vm.serializeJson(o, manifest);
        if (!reuseDelegate) vm.serializeAddress(o, "delegateV3", currentDelegate);
        if (previousRouter != address(0)) vm.serializeAddress(o, "launchRouterV2", previousRouter);
        vm.serializeAddress(o, "delegate", delegate);
        vm.writeJson(vm.serializeAddress(o, "launchRouter", address(router)), MANIFEST);
    }

    function _configureRouter(LeviosaLaunchRouter router, string memory pads) private {
        LaunchVenueFns.register(
            router,
            LaunchVenueFns.Venues({
                gamaFactory: vm.parseJsonAddress(pads, ".launchpads.gamapad.factory"),
                gamaRouter: vm.parseJsonAddress(pads, ".launchpads.gamapad.dexRouter"),
                deusRouter: vm.parseJsonAddress(pads, ".launchpads.deuslaunch.dexRouter"),
                jakduRouter: vm.parseJsonAddress(pads, ".launchpads.jakdupump.dexRouter"),
                joseonFactory: vm.parseJsonAddress(pads, ".launchpads.joseon.factory"),
                joseonRouter: vm.parseJsonAddress(pads, ".launchpads.joseon.dexRouter"),
                floor1Market: vm.parseJsonAddress(pads, ".launchpads.floor1.market"),
                gasokRouter: vm.parseJsonAddress(pads, ".launchpads.gasok.dexRouter"),
                giwaMarketsPump: vm.parseJsonAddress(pads, ".launchpads.giwamarkets.pump"),
                giwadotfunRouter: vm.parseJsonAddress(pads, ".launchpads.giwadotfun.dexRouter"),
                giwaTools: vm.parseJsonAddress(pads, ".launchpads.giwatools.launchpad"),
                gamaLaunchpads: vm.parseJsonAddressArray(pads, ".launchpads.gamalaunchpad.launchpads"),
                gamaLaunchpadRouter: vm.parseJsonAddress(pads, ".launchpads.gamalaunchpad.dexRouter"),
                naruswapRouter: vm.parseJsonAddress(pads, ".launchpads.naruswap.dexRouter")
            })
        );
    }

    function _configurePolicy(
        PolicyRegistry policy,
        string memory manifest,
        string memory pads,
        address router,
        address previousRouter
    ) private {
        // The router refuses these, and they stay on its observed list so a
        // mistake there would still be measured and capped. Launch tokens are
        // not listed: they have no KRW feed, and selling one is not an outflow.
        address[] memory protectedAssets = new address[](5);
        protectedAssets[0] = vm.parseJsonAddress(manifest, ".krw");
        protectedAssets[1] = vm.parseJsonAddress(manifest, ".weth9");
        protectedAssets[2] = vm.parseJsonAddress(manifest, ".mweth");
        protectedAssets[3] = vm.parseJsonAddress(manifest, ".mwbtc");
        protectedAssets[4] = vm.parseJsonAddress(manifest, ".savingsVault");

        policy.setTarget(router, true, protectedAssets);
        policy.setSpender(router, true);
        bytes4[] memory routerCalls = new bytes4[](3);
        routerCalls[0] = LeviosaLaunchRouter.buy.selector;
        routerCalls[1] = LeviosaLaunchRouter.sell.selector;
        routerCalls[2] = LeviosaLaunchRouter.payFee.selector;
        policy.setCalls(router, routerCalls, true);

        // These launchpads lock a token to its curve until graduation, so the
        // router cannot hold it in between. The wallet trades with them directly
        // and pays the fee through LeviosaLaunchRouter.payFee in the same batch.
        address notus = vm.parseJsonAddress(pads, ".launchpads.notus.launchpad");
        address pump = vm.parseJsonAddress(pads, ".launchpads.giwamarkets.pump");
        address giwadotfun = vm.parseJsonAddress(pads, ".launchpads.giwadotfun.launchpad");
        policy.setTarget(notus, true, protectedAssets);
        policy.setSpender(notus, true);
        policy.setTarget(pump, true, protectedAssets);
        policy.setSpender(pump, true);
        // Its sale burns the tokens without an allowance, so it is no spender.
        policy.setTarget(giwadotfun, true, protectedAssets);

        // Only the two trades that pay the caller. Each of these contracts has
        // more: a buy for a named recipient, token creation, its admin surface.
        bytes4[] memory curveCalls = new bytes4[](2);
        curveCalls[0] = bytes4(keccak256("buy(address,uint256)"));
        curveCalls[1] = bytes4(keccak256("sell(address,uint256,uint256)"));
        policy.setCalls(notus, curveCalls, true);
        policy.setCalls(pump, curveCalls, true);
        curveCalls[0] = bytes4(keccak256("buyTokens(address,uint256)"));
        curveCalls[1] = bytes4(keccak256("sellTokens(address,uint256,uint256)"));
        policy.setCalls(giwadotfun, curveCalls, true);

        if (previousRouter != address(0) && previousRouter != router) {
            policy.setTarget(previousRouter, false, new address[](0));
            policy.setSpender(previousRouter, false);
        }

        // The manager swaps to a free recipient, so it may not be handed a token
        // nobody measures, and it can move WETH. Its swaps approve the exact
        // amount, so they need no lasting allowance.
        address manager = vm.parseJsonAddress(manifest, ".miniV3Manager");
        address[] memory managed = new address[](4);
        managed[0] = protectedAssets[0];
        managed[1] = protectedAssets[1];
        managed[2] = protectedAssets[2];
        managed[3] = protectedAssets[3];
        policy.setTarget(manager, true, managed);
        policy.setSpender(manager, false);
    }
}
