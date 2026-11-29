// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {LeviosaFeeVault} from "../src/launchpad/LeviosaFeeVault.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";
import {BoundedPriceKeeper} from "../src/policy/BoundedPriceKeeper.sol";
import {Owned} from "../src/policy/Owned.sol";
import {MockKRW} from "../src/mocks/MockKRW.sol";
import {Selectors} from "./utils/Selectors.sol";

/// @notice One test per finding of the 2026-11 review that the source now closes.
///         Each is the review's proof of concept with the outcome inverted.
contract AuditRegressionsTest is Test {
    uint256 constant T0 = 1_800_000_000;
    uint256 constant USER_PK = 0xA11CE;
    uint256 constant STEP_UP_PK = 0x5EC0D;
    address constant MINSU = address(0x1111);
    address constant SPENDER = address(0xBAD1);
    address constant KEEPER = address(0x0F);
    uint256 constant DAILY = 1_000_000e18;
    uint256 constant STEP_UP = 300_000e18;

    address user;
    MockKRW krw;
    KrwOracle oracle;
    PolicyRegistry policy;
    LeviosaDelegate delegate;

    function setUp() public {
        vm.warp(T0);
        user = vm.addr(USER_PK);
        krw = new MockKRW(address(this));
        oracle = new KrwOracle(address(this));
        policy = new PolicyRegistry(address(this), oracle);
        delegate = new LeviosaDelegate(policy, SessionScope(address(0)));
        policy.setStepUpSigner(vm.addr(STEP_UP_PK));
        oracle.setFeed(address(krw), 1e18, 18);
        policy.setTierLimits(0, DAILY, DAILY, STEP_UP);

        address[] memory assets = new address[](1);
        assets[0] = address(krw);
        policy.setTarget(address(krw), true, assets);
        policy.setCalls(address(krw), Selectors.list(IERC20.transfer.selector, IERC20.approve.selector), true);
        policy.setVerifiedRecipient(MINSU, true);

        krw.mint(user, 100_000_000e18);
        vm.signAndAttachDelegation(address(delegate), USER_PK);
    }

    function _acct() internal view returns (LeviosaDelegate) {
        return LeviosaDelegate(payable(user));
    }

    function _call(bytes memory data) internal view returns (LeviosaDelegate.Call[] memory calls) {
        calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({to: address(krw), value: 0, data: data});
    }

    /// @dev Signs and submits a batch, co-signed by the step-up key when asked.
    ///      `revertData` is what the submission must revert with, empty for none.
    function _exec(LeviosaDelegate.Call[] memory calls, uint256 maxOutflowKrw, bool steppedUp, bytes memory revertData)
        internal
    {
        address[] memory assets = new address[](0);
        uint256 nonce = _acct().nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, maxOutflowKrw, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);
        bytes memory stepUp;
        if (steppedUp) {
            (v, r, s) = vm.sign(STEP_UP_PK, _acct().hashStepUp(digest));
            stepUp = abi.encodePacked(r, s, v);
        }
        if (revertData.length != 0) vm.expectRevert(revertData);
        _acct().execute(calls, assets, maxOutflowKrw, nonce, deadline, sig, stepUp);
    }

    function _send(uint256 amount, bool steppedUp, bytes memory revertData) internal {
        _exec(_call(abi.encodeCall(IERC20.transfer, (MINSU, amount))), amount, steppedUp, revertData);
    }

    // --- M-01: an allowance granted without `approve` ------------------------

    function test_M01_aFunctionThePolicyDoesNotListIsRefused() public {
        bytes4 increaseAllowance = bytes4(keccak256("increaseAllowance(address,uint256)"));
        _exec(
            _call(abi.encodeWithSelector(increaseAllowance, SPENDER, type(uint256).max)),
            0,
            true,
            abi.encodeWithSelector(LeviosaDelegate.CallNotAllowed.selector, address(krw), increaseAllowance)
        );
        assertEq(krw.allowance(user, SPENDER), 0);
    }

    function testFuzz_M01_onlyListedFunctionsReachAListedToken(bytes4 selector) public {
        vm.assume(selector != IERC20.transfer.selector && selector != IERC20.approve.selector);
        _exec(
            _call(abi.encodePacked(selector, uint256(uint160(SPENDER)), uint256(1))),
            0,
            true,
            abi.encodeWithSelector(LeviosaDelegate.CallNotAllowed.selector, address(krw), selector)
        );
    }

    function test_M01_delistingAFunctionClosesIt() public {
        policy.setCalls(address(krw), Selectors.list(IERC20.transfer.selector), false);
        _send(
            1e18,
            true,
            abi.encodeWithSelector(LeviosaDelegate.CallNotAllowed.selector, address(krw), IERC20.transfer.selector)
        );
    }

    // --- I-01: recipient screening on calldata of the wrong length -----------

    function test_I01_aTransferWithTrailingBytesIsRefused() public {
        bytes memory padded = abi.encodePacked(abi.encodeCall(IERC20.transfer, (MINSU, 1e18)), uint256(0));
        _exec(
            _call(padded),
            1e18,
            true,
            abi.encodeWithSelector(LeviosaDelegate.MalformedCall.selector, address(krw), IERC20.transfer.selector)
        );
    }

    function test_I01_aTruncatedTransferIsRefused() public {
        bytes memory short = abi.encodePacked(IERC20.transfer.selector, uint256(uint160(MINSU)));
        _exec(
            _call(short),
            0,
            true,
            abi.encodeWithSelector(LeviosaDelegate.MalformedCall.selector, address(krw), IERC20.transfer.selector)
        );
    }

    // --- L-01: step-up counted per batch -------------------------------------

    function test_L01_splitBatchesReachTheStepUpTogether() public {
        _send(150_000e18, false, "");
        assertEq(_acct().stepUpHeadroomKrw(), 150_000e18);
        _send(150_000e18, false, abi.encodeWithSelector(LeviosaDelegate.StepUpRequired.selector, 300_000e18, STEP_UP));
        assertEq(krw.balanceOf(MINSU), 150_000e18);
    }

    function test_L01_aSecondFactorClearsTheCount() public {
        _send(200_000e18, false, "");
        _send(200_000e18, true, "");
        assertEq(_acct().stepUpHeadroomKrw(), STEP_UP);
        _send(299_999e18, false, "");
    }

    function test_L01_theCountDrainsOverADay() public {
        _send(200_000e18, false, "");
        vm.warp(T0 + 12 hours);
        // Half a day returns half the threshold: 200,000 - 150,000 still counted.
        assertEq(_acct().stepUpHeadroomKrw(), 250_000e18);
        _send(250_000e18, false, abi.encodeWithSelector(LeviosaDelegate.StepUpRequired.selector, 300_000e18, STEP_UP));
        _send(249_999e18, false, "");
    }

    // --- L-02: two limits either side of a window boundary -------------------

    function test_L02_noSecondLimitAtTheBoundary() public {
        vm.warp(T0 + 1 days - 1);
        _send(DAILY, true, "");
        // Under fixed windows the next second opened a fresh limit.
        vm.warp(T0 + 1 days + 1);
        uint256 back = DAILY * 2 / 1 days;
        assertEq(_acct().remainingDailyKrw(), back);
        _send(DAILY, true, abi.encodeWithSelector(LeviosaDelegate.DailyLimitExceeded.selector, DAILY, back));
    }

    function test_L02_theLimitReturnsAtAConstantRate() public {
        _send(DAILY, true, "");
        vm.warp(T0 + 6 hours);
        assertEq(_acct().remainingDailyKrw(), DAILY / 4);
        assertEq(_acct().windowResetsAt(), T0 + 1 days);
        vm.warp(T0 + 1 days);
        assertEq(_acct().remainingDailyKrw(), DAILY);
    }

    function testFuzz_L02_spendNeverExceedsOneLimitPlusWhatDrained(uint32 gap, uint256 first, uint256 second) public {
        gap = uint32(bound(gap, 0, 2 days));
        first = bound(first, 1e18, DAILY);
        second = bound(second, 1e18, DAILY);
        _send(first, true, "");
        vm.warp(T0 + gap);
        uint256 drained = gap >= 1 days ? DAILY : DAILY * gap / 1 days;
        uint256 used = first > drained ? first - drained : 0;
        if (second > DAILY - used) {
            _send(
                second, true, abi.encodeWithSelector(LeviosaDelegate.DailyLimitExceeded.selector, second, DAILY - used)
            );
        } else {
            _send(second, true, "");
            assertEq(_acct().remainingDailyKrw(), DAILY - used - second);
        }
    }

    function test_L02_theFeeVaultCapHasNoBoundaryEither() public {
        uint256 signerPk = 0xFEE;
        LeviosaFeeVault vault = new LeviosaFeeVault(address(this), vm.addr(signerPk), 1 ether);
        vm.deal(address(vault), 10 ether);

        vm.warp(T0 + 1 days - 1);
        _claim(vault, signerPk, address(0xAA), 1 ether, "");
        vm.warp(T0 + 1 days + 1);
        uint256 back = uint256(1 ether) * 2 / 1 days;
        _claim(
            vault,
            signerPk,
            address(0xBB),
            1 ether,
            abi.encodeWithSelector(LeviosaFeeVault.PayoutCapExceeded.selector, 1 ether, back)
        );
    }

    function _claim(
        LeviosaFeeVault vault,
        uint256 signerPk,
        address account,
        uint256 cumulative,
        bytes memory revertData
    ) internal {
        uint256 deadline = block.timestamp + 60;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, vault.hashClaim(account, cumulative, deadline));
        if (revertData.length != 0) vm.expectRevert(revertData);
        vault.claim(account, cumulative, deadline, abi.encodePacked(r, s, v));
    }

    // --- L-03: what the oracle accepts ---------------------------------------

    function test_L03_aZeroPriceIsRefused() public {
        vm.expectRevert(abi.encodeWithSelector(KrwOracle.ZeroPrice.selector, address(krw)));
        oracle.setFeed(address(krw), 0, 18);
    }

    function test_L03_decimalsAreBounded() public {
        vm.expectRevert(abi.encodeWithSelector(KrwOracle.DecimalsTooLarge.selector, address(krw), 37));
        oracle.setFeed(address(krw), 1e18, 37);
    }

    function test_L03_mismatchedListsAreRefused() public {
        vm.expectRevert(KrwOracle.LengthMismatch.selector);
        oracle.setFeeds(new address[](2), new uint256[](1), new uint8[](2));
    }

    function test_L03_dustIsValuedAboveZero() public {
        oracle.setFeed(address(0xD057), 1e17, 18);
        assertEq(oracle.valueInKrw(address(0xD057), 1), 1);
        assertEq(oracle.valueInKrw(address(0xD057), 0), 0);
    }

    // --- L-04: keeper bounds --------------------------------------------------

    function _keeper() internal returns (BoundedPriceKeeper keeper) {
        keeper = new BoundedPriceKeeper(address(this), oracle, KEEPER, 500, 2000, 60);
        oracle.transferOwnership(address(keeper));
        keeper.acceptOracle();
    }

    function test_L04_repeatedPushesStopAtTheDriftBound() public {
        BoundedPriceKeeper keeper = _keeper();
        uint256 price = 1e18;
        vm.startPrank(KEEPER);
        for (uint256 i = 1; i <= 4; ++i) {
            vm.warp(T0 + i * 60);
            price = price * 104 / 100;
            keeper.push(address(krw), price);
        }
        // 1.04^4 is 17% above the anchor; a fifth step would be 21.7%.
        vm.warp(T0 + 5 * 60);
        uint256 next = price * 104 / 100;
        vm.expectRevert(abi.encodeWithSelector(BoundedPriceKeeper.DriftTooLarge.selector, 1e18, next));
        keeper.push(address(krw), next);
        vm.stopPrank();
    }

    function test_L04_onlyTheOwnerMovesTheAnchor() public {
        BoundedPriceKeeper keeper = _keeper();
        keeper.setFeed(address(krw), 2e18, 18);
        assertEq(keeper.anchor(address(krw)), 2e18);
        vm.warp(T0 + 60);
        vm.prank(KEEPER);
        keeper.push(address(krw), 2.1e18);
    }

    function test_L04_boundsAreValidated() public {
        vm.expectRevert(BoundedPriceKeeper.InvalidBounds.selector);
        new BoundedPriceKeeper(address(this), oracle, KEEPER, 0, 2000, 60);
        vm.expectRevert(BoundedPriceKeeper.InvalidBounds.selector);
        new BoundedPriceKeeper(address(this), oracle, KEEPER, 1001, 2000, 60);
        vm.expectRevert(BoundedPriceKeeper.InvalidBounds.selector);
        new BoundedPriceKeeper(address(this), oracle, KEEPER, 500, 499, 60);
        vm.expectRevert(BoundedPriceKeeper.InvalidBounds.selector);
        new BoundedPriceKeeper(address(this), oracle, KEEPER, 500, 5001, 60);
        vm.expectRevert(BoundedPriceKeeper.InvalidBounds.selector);
        new BoundedPriceKeeper(address(this), oracle, KEEPER, 500, 2000, 0);

        BoundedPriceKeeper keeper = new BoundedPriceKeeper(address(this), oracle, KEEPER, 500, 2000, 60);
        vm.expectRevert(BoundedPriceKeeper.InvalidBounds.selector);
        keeper.setBounds(10_000, 10_000, 1);
    }

    // --- M-02: the owner key --------------------------------------------------

    function test_M02_ownershipCannotBeRenounced() public {
        vm.expectRevert(Owned.RenounceDisabled.selector);
        policy.renounceOwnership();
        vm.expectRevert(Owned.RenounceDisabled.selector);
        oracle.renounceOwnership();
    }

    function test_M02_aTransferWaitsForTheNewOwner() public {
        address next = address(0x5AFE);
        policy.transferOwnership(next);
        assertEq(policy.owner(), address(this));

        vm.prank(address(0xBEEF));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(0xBEEF)));
        policy.acceptOwnership();

        vm.prank(next);
        policy.acceptOwnership();
        assertEq(policy.owner(), next);
    }

    function test_M02_theTierWriterSetsTiersAndNothingElse() public {
        address writer = address(0x7135);
        policy.setTierWriter(writer);

        vm.startPrank(writer);
        policy.setTier(user, 2);
        assertEq(policy.tierOf(user), 2);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, writer));
        policy.setTierLimits(0, 1, 1, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, writer));
        policy.setTarget(SPENDER, true, new address[](0));
        vm.stopPrank();

        vm.prank(address(0xBEEF));
        vm.expectRevert(abi.encodeWithSelector(PolicyRegistry.NotTierWriter.selector, address(0xBEEF)));
        policy.setTier(user, 3);
    }
}
