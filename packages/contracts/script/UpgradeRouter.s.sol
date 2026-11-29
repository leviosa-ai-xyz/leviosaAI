// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {IVordaLaunchpad, IVordaReferral} from "./AddVorda.s.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Replaces the delegate and the launch router with the current source,
///         after the second scan's fixes, and keeps everything else.
/// @dev The registry, the session scope, the oracle, the fee vault and both
///      adapters stay. The new router is listed on the registry and the scope
///      in place of the old one, which is delisted: its buy pays out whatever
///      the router holds, and nothing should reach it any more. Accounts pick
///      the new delegate up with a new 7702 authorization.
///
///        forge script script/UpgradeRouter.s.sol --rpc-url giwa --broadcast --slow
contract UpgradeRouter is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";
    uint8 constant VORDA_ACTIVE = 1;
    uint256 constant VORDA_FIRST_TRADE = 0.00001 ether;

    string manifest;
    string pads;
    address deployer;
    PolicyRegistry policy;
    SessionScope scope;
    LeviosaLaunchRouter oldRouter;
    LeviosaDelegate delegate;
    LeviosaLaunchRouter router;

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        deployer = vm.addr(pk);
        manifest = vm.readFile(MANIFEST);
        pads = vm.readFile(LAUNCHPADS);
        policy = PolicyRegistry(_at(".policyRegistry"));
        scope = SessionScope(_at(".sessionScope"));
        oldRouter = LeviosaLaunchRouter(payable(_at(".launchRouter")));
        require(policy.owner() == deployer, "deployer does not own the policy registry");
        require(scope.owner() == deployer, "deployer does not own the session scope");

        console2.log("deployer", deployer, deployer.balance);
        vm.startBroadcast(pk);

        delegate = new LeviosaDelegate(policy, scope);
        _deployRouter();
        _swapListings();

        vm.stopBroadcast();

        console2.log("delegate", address(delegate));
        console2.log("launchRouter", address(router));

        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return;
        string memory o = "deployment";
        vm.serializeJson(o, manifest);
        vm.serializeAddress(o, "delegateV6", _at(".delegate"));
        vm.serializeAddress(o, "launchRouterV4", address(oldRouter));
        vm.serializeAddress(o, "delegate", address(delegate));
        vm.writeJson(vm.serializeAddress(o, "launchRouter", address(router)), MANIFEST);
    }

    function _deployRouter() private {
        router = new LeviosaLaunchRouter(
            deployer, oldRouter.treasury(), oldRouter.buyFeeBps(), oldRouter.sellFeeBps(), policy, _at(".weth9")
        );
        LaunchVenueFns.register(
            router,
            LaunchVenueFns.Venues({
                gamaFactory: _pad("gamapad.factory"),
                gamaRouter: _pad("gamapad.dexRouter"),
                deusRouter: _pad("deuslaunch.dexRouter"),
                jakduRouter: _pad("jakdupump.dexRouter"),
                joseonFactory: _pad("joseon.factory"),
                joseonRouter: _pad("joseon.dexRouter"),
                floor1Market: _pad("floor1.market"),
                gasokRouter: _pad("gasok.dexRouter"),
                giwaMarketsPump: _pad("giwamarkets.pump"),
                giwadotfunRouter: _pad("giwadotfun.dexRouter"),
                giwaTools: _pad("giwatools.launchpad"),
                gamaLaunchpads: vm.parseJsonAddressArray(pads, ".launchpads.gamalaunchpad.launchpads"),
                gamaLaunchpadRouter: _pad("gamalaunchpad.dexRouter"),
                naruswapRouter: _pad("naruswap.dexRouter")
            })
        );
        // The adapters did not change: the new router lists the ones there.
        LaunchVenueFns.registerGiwater(router, _pad("giwater.adapter"));
        LaunchVenueFns.registerAmmora(router, _pad("ammora.adapter"), _pad("ammora.dexRouter"));
        LaunchVenueFns.registerAmmoraRouter(router, _pad("ammora.mainRouter"));
        LaunchVenueFns.registerGamaWin(router, _pad("gamawin.tradeRouter"));
        LaunchVenueFns.registerCustos(router, _pad("custos.launchpad"));
        LaunchVenueFns.registerSoom(router, _pad("soom.router"));

        address vorda = _pad("vorda.launchpad");
        LaunchVenueFns.registerVorda(router, vorda, _pad("vorda.dexRouter"));
        _bindVorda(vorda);
    }

    /// @dev See `AddVorda.s.sol`: the router's first Vorda trade names no referrer.
    function _bindVorda(address launchpad) private {
        IVordaLaunchpad vorda = IVordaLaunchpad(launchpad);
        IVordaReferral referral = IVordaReferral(vorda.referral());
        if (address(referral) == address(0) || referral.hasTraded(address(router))) return;

        address token;
        for (uint256 i = vorda.tokenCount(); i > 0 && token == address(0); --i) {
            address candidate = vorda.allTokens(i - 1);
            if (vorda.status(candidate) == VORDA_ACTIVE) token = candidate;
        }
        require(token != address(0), "no Vorda curve to trade");

        router.buy{value: VORDA_FIRST_TRADE}(
            LeviosaLaunchRouter.BuyOrder({
                venue: launchpad,
                curveFactory: address(0),
                token: token,
                minTokensOut: 1,
                maxFeeBps: router.buyFeeBps(),
                deadline: block.timestamp + 10 minutes,
                data: abi.encodeCall(IVordaLaunchpad.buy, (token, 1, address(0)))
            })
        );
    }

    /// @dev The new router takes the old one's place on the registry and the scope.
    function _swapListings() private {
        address[] memory protectedAssets = new address[](5);
        protectedAssets[0] = _at(".krw");
        protectedAssets[1] = _at(".weth9");
        protectedAssets[2] = _at(".mweth");
        protectedAssets[3] = _at(".mwbtc");
        protectedAssets[4] = _at(".savingsVault");

        bytes4[] memory calls = new bytes4[](3);
        calls[0] = LeviosaLaunchRouter.buy.selector;
        calls[1] = LeviosaLaunchRouter.sell.selector;
        calls[2] = LeviosaLaunchRouter.payFee.selector;

        policy.setTarget(address(router), true, protectedAssets);
        policy.setSpender(address(router), true);
        policy.setCalls(address(router), calls, true);
        scope.setCalls(address(router), calls, true);

        policy.setCalls(address(oldRouter), calls, false);
        policy.setSpender(address(oldRouter), false);
        policy.setTarget(address(oldRouter), false, new address[](0));
        scope.setCalls(address(oldRouter), calls, false);
    }

    function _at(string memory key) private view returns (address) {
        return vm.parseJsonAddress(manifest, key);
    }

    function _pad(string memory key) private view returns (address) {
        return vm.parseJsonAddress(pads, string.concat(".launchpads.", key));
    }
}
