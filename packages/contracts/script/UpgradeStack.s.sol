// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {LeviosaAmmoraAdapter} from "../src/launchpad/LeviosaAmmoraAdapter.sol";
import {LeviosaFeeVault} from "../src/launchpad/LeviosaFeeVault.sol";
import {LeviosaInfinityAdapter} from "../src/launchpad/LeviosaInfinityAdapter.sol";
import {LeviosaLaunchRouter} from "../src/launchpad/LeviosaLaunchRouter.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {IVordaLaunchpad, IVordaReferral} from "./AddVorda.s.sol";
import {LaunchVenueFns} from "./LaunchVenueFns.sol";

/// @notice Replaces every Leviosa contract on GIWA Sepolia with the current
///         source, next to the ones already there, and carries their
///         configuration over.
/// @dev Tokens, pools, the swap manager, the savings vault and every launchpad
///      stay as they are. The oracle, the registry, the session scope, the
///      delegate, the fee vault, the router and its two adapters are new, and the
///      manifest keeps the previous addresses under versioned keys. Feeds, tier
///      limits, the step-up signer, fees and the vault's signer and cap are read
///      from the contracts being replaced. Accounts pick the new delegate up with
///      a new 7702 authorization. Tiers are not copied: the registry now keeps
///      its own map, written with `setTier`.
///
///        forge script script/UpgradeStack.s.sol --rpc-url giwa --broadcast --slow
contract UpgradeStack is Script {
    uint256 constant GIWA_SEPOLIA = 91342;
    string constant MANIFEST = "./deployments/91342.json";
    string constant LAUNCHPADS = "./deployments/launchpads.91342.json";
    uint8 constant VORDA_ACTIVE = 1;
    uint256 constant VORDA_FIRST_TRADE = 0.00001 ether;

    // Held in storage rather than threaded through as locals: `run` otherwise
    // overflows the stack.
    string manifest;
    string pads;
    address deployer;
    KrwOracle oldOracle;
    PolicyRegistry oldPolicy;
    LeviosaLaunchRouter oldRouter;
    LeviosaFeeVault oldVault;

    KrwOracle oracle;
    PolicyRegistry policy;
    SessionScope scope;
    LeviosaDelegate delegate;
    LeviosaFeeVault vault;
    LeviosaLaunchRouter router;
    address giwaterAdapter;
    address ammoraAdapter;

    function run() external {
        require(block.chainid == GIWA_SEPOLIA, "testnet only");

        uint256 pk = vm.envUint("PRIVATE_KEY");
        deployer = vm.addr(pk);
        manifest = vm.readFile(MANIFEST);
        pads = vm.readFile(LAUNCHPADS);
        oldOracle = KrwOracle(_at(".krwOracle"));
        oldPolicy = PolicyRegistry(_at(".policyRegistry"));
        oldRouter = LeviosaLaunchRouter(payable(_at(".launchRouter")));
        oldVault = LeviosaFeeVault(payable(_at(".feeVault")));
        require(oldPolicy.owner() == deployer, "deployer does not own the policy registry");

        console2.log("deployer", deployer, deployer.balance);
        vm.startBroadcast(pk);

        _deployOracle();
        _deployPolicy();
        _deploySessions();
        _deployRouter();
        _listOnPolicy();
        _moveVaultBalance();

        vm.stopBroadcast();

        console2.log("krwOracle", address(oracle));
        console2.log("policyRegistry", address(policy));
        console2.log("sessionScope", address(scope));
        console2.log("delegate", address(delegate));
        console2.log("feeVault", address(vault));
        console2.log("launchRouter", address(router));
        console2.log("giwater.adapter", giwaterAdapter);
        console2.log("ammora.adapter", ammoraAdapter);

        // A dry run predicts addresses that will never exist.
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return;
        _write();
    }

    // --- steps -------------------------------------------------------------

    /// @dev The testnet prices are constants nobody refreshes, so the staleness
    ///      window is carried over with them. A mainnet oracle keeps the default
    ///      and takes its prices from a keeper.
    function _deployOracle() private {
        oracle = new KrwOracle(deployer);
        address[5] memory assets = [address(0), _at(".krw"), _at(".weth9"), _at(".mweth"), _at(".mwbtc")];
        for (uint256 i; i < assets.length; ++i) {
            (uint256 krwPerUnit, uint8 assetDecimals,) = oldOracle.feeds(assets[i]);
            oracle.setFeed(assets[i], krwPerUnit, assetDecimals);
        }
        oracle.setMaxStaleness(oldOracle.maxStaleness());
    }

    function _deployPolicy() private {
        policy = new PolicyRegistry(deployer, oracle);
        policy.setStepUpSigner(oldPolicy.stepUpSigner());
        for (uint8 tier; tier < 4; ++tier) {
            (uint256 dailyKrw, uint256 perTxKrw, uint256 stepUpKrw) = oldPolicy.tierLimits(tier);
            policy.setTierLimits(tier, dailyKrw, perTxKrw, stepUpKrw);
        }
    }

    function _deploySessions() private {
        scope = new SessionScope(deployer);
        delegate = new LeviosaDelegate(policy, scope);
        vault = new LeviosaFeeVault(deployer, oldVault.signer(), oldVault.maxPayoutPerWindow());
    }

    function _deployRouter() private {
        router = new LeviosaLaunchRouter(
            deployer, address(vault), oldRouter.buyFeeBps(), oldRouter.sellFeeBps(), policy, _at(".weth9")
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

        address weth = vm.parseJsonAddress(pads, ".weth");
        giwaterAdapter = address(new LeviosaInfinityAdapter(_pad("giwater.vault"), _pad("giwater.poolManager"), weth));
        ammoraAdapter = address(new LeviosaAmmoraAdapter(_pad("ammora.factory"), weth));
        LaunchVenueFns.registerGiwater(router, giwaterAdapter);
        LaunchVenueFns.registerAmmora(router, ammoraAdapter, _pad("ammora.dexRouter"));
        LaunchVenueFns.registerAmmoraRouter(router, _pad("ammora.mainRouter"));
        LaunchVenueFns.registerGamaWin(router, _pad("gamawin.tradeRouter"));
        LaunchVenueFns.registerCustos(router, _pad("custos.launchpad"));
        LaunchVenueFns.registerSoom(router, _pad("soom.router"));

        address vorda = _pad("vorda.launchpad");
        LaunchVenueFns.registerVorda(router, vorda, _pad("vorda.dexRouter"));
        _bindVorda(vorda);

        bytes4[] memory routerCalls = _routerCalls();
        scope.setCalls(address(router), routerCalls, true);
        scope.setCalls(_pad("notus.launchpad"), _curveCalls(), true);
        scope.setCalls(_pad("giwamarkets.pump"), _curveCalls(), true);
        scope.setCalls(_pad("giwadotfun.launchpad"), _giwadotfunCalls(), true);
    }

    /// @dev Vorda binds a trader to the first referrer it names, for good, and
    ///      the router is one trader for every wallet. See `AddVorda.s.sol`.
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

    /// @dev What the registry being replaced lists, target for target, plus the
    ///      functions a batch may reach each one through.
    function _listOnPolicy() private {
        address krw = _at(".krw");
        address weth9 = _at(".weth9");
        address mweth = _at(".mweth");
        address mwbtc = _at(".mwbtc");
        address savings = _at(".savingsVault");
        address manager = _at(".miniV3Manager");

        bytes4[] memory tokenCalls = new bytes4[](2);
        tokenCalls[0] = IERC20.transfer.selector;
        tokenCalls[1] = IERC20.approve.selector;
        address[4] memory tokens = [krw, weth9, mweth, mwbtc];
        address[] memory one = new address[](1);
        for (uint256 i; i < tokens.length; ++i) {
            one[0] = tokens[i];
            policy.setTarget(tokens[i], true, one);
            policy.setCalls(tokens[i], tokenCalls, true);
        }
        bytes4[] memory wrapCalls = new bytes4[](2);
        wrapCalls[0] = bytes4(keccak256("deposit()"));
        wrapCalls[1] = bytes4(keccak256("withdraw(uint256)"));
        policy.setCalls(weth9, wrapCalls, true);

        // The manager swaps to a free recipient, so every asset it can move is
        // observed on any batch that touches it. Its swaps approve the exact
        // amount, so it is no spender.
        address[] memory managed = new address[](4);
        managed[0] = krw;
        managed[1] = weth9;
        managed[2] = mweth;
        managed[3] = mwbtc;
        policy.setTarget(manager, true, managed);
        bytes4[] memory swapCalls = new bytes4[](1);
        swapCalls[0] = bytes4(keccak256("exactInputSingle(address,address,uint256,uint256,address)"));
        policy.setCalls(manager, swapCalls, true);

        one[0] = krw;
        policy.setTarget(savings, true, one);
        bytes4[] memory savingsCalls = new bytes4[](2);
        savingsCalls[0] = bytes4(keccak256("deposit(uint256,address)"));
        savingsCalls[1] = bytes4(keccak256("redeem(uint256,address,address)"));
        policy.setCalls(savings, savingsCalls, true);

        // The router refuses these, and they stay on its observed list so a
        // mistake there would still be measured and capped.
        address[] memory protectedAssets = new address[](5);
        protectedAssets[0] = krw;
        protectedAssets[1] = weth9;
        protectedAssets[2] = mweth;
        protectedAssets[3] = mwbtc;
        protectedAssets[4] = savings;

        policy.setTarget(address(router), true, protectedAssets);
        policy.setSpender(address(router), true);
        policy.setCalls(address(router), _routerCalls(), true);

        // These launchpads lock a token to its curve until graduation, so the
        // wallet trades with them directly and pays the fee through `payFee`.
        address notus = _pad("notus.launchpad");
        address pump = _pad("giwamarkets.pump");
        address giwadotfun = _pad("giwadotfun.launchpad");
        policy.setTarget(notus, true, protectedAssets);
        policy.setSpender(notus, true);
        policy.setCalls(notus, _curveCalls(), true);
        policy.setTarget(pump, true, protectedAssets);
        policy.setSpender(pump, true);
        policy.setCalls(pump, _curveCalls(), true);
        // Its sale burns the tokens without an allowance, so it is no spender.
        policy.setTarget(giwadotfun, true, protectedAssets);
        policy.setCalls(giwadotfun, _giwadotfunCalls(), true);
    }

    /// @dev Fees the old router collected belong to the same rewards ledger.
    function _moveVaultBalance() private {
        uint256 balance = address(oldVault).balance;
        if (balance != 0) oldVault.sweep(address(vault), balance);
    }

    function _write() private {
        string memory o = "deployment";
        vm.serializeJson(o, manifest);
        vm.serializeAddress(o, "krwOracleV1", address(oldOracle));
        vm.serializeAddress(o, "policyRegistryV2", address(oldPolicy));
        vm.serializeAddress(o, "sessionScopeV1", _at(".sessionScope"));
        vm.serializeAddress(o, "delegateV5", _at(".delegate"));
        vm.serializeAddress(o, "feeVaultV1", address(oldVault));
        vm.serializeAddress(o, "launchRouterV3", address(oldRouter));
        vm.serializeAddress(o, "krwOracle", address(oracle));
        vm.serializeAddress(o, "policyRegistry", address(policy));
        vm.serializeAddress(o, "sessionScope", address(scope));
        vm.serializeAddress(o, "delegate", address(delegate));
        vm.serializeAddress(o, "feeVault", address(vault));
        vm.writeJson(vm.serializeAddress(o, "launchRouter", address(router)), MANIFEST);

        vm.writeJson(vm.toString(giwaterAdapter), LAUNCHPADS, ".launchpads.giwater.adapter");
        vm.writeJson(vm.toString(ammoraAdapter), LAUNCHPADS, ".launchpads.ammora.adapter");
    }

    // --- helpers -----------------------------------------------------------

    function _at(string memory key) private view returns (address) {
        return vm.parseJsonAddress(manifest, key);
    }

    function _pad(string memory key) private view returns (address) {
        return vm.parseJsonAddress(pads, string.concat(".launchpads.", key));
    }

    function _routerCalls() private pure returns (bytes4[] memory calls) {
        calls = new bytes4[](3);
        calls[0] = LeviosaLaunchRouter.buy.selector;
        calls[1] = LeviosaLaunchRouter.sell.selector;
        calls[2] = LeviosaLaunchRouter.payFee.selector;
    }

    /// @dev Only the two trades that pay the caller.
    function _curveCalls() private pure returns (bytes4[] memory calls) {
        calls = new bytes4[](2);
        calls[0] = bytes4(keccak256("buy(address,uint256)"));
        calls[1] = bytes4(keccak256("sell(address,uint256,uint256)"));
    }

    function _giwadotfunCalls() private pure returns (bytes4[] memory calls) {
        calls = new bytes4[](2);
        calls[0] = bytes4(keccak256("buyTokens(address,uint256)"));
        calls[1] = bytes4(keccak256("sellTokens(address,uint256,uint256)"));
    }
}
