// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";
import {MockKRW} from "../src/mocks/MockKRW.sol";
import {Selectors} from "./utils/Selectors.sol";

/// @dev Exercises the delegate under a real EIP-7702 delegation, so the tests
///      run against the same `address(this) == EOA` semantics as production.
contract LeviosaDelegateTest is Test {
    uint256 constant USER_PK = 0xA11CE;
    /// @dev The backend key that co-signs once the user passes 2FA.
    uint256 constant STEP_UP_PK = 0x2FA;
    address user;

    address constant RELAYER = address(0xBEEF);
    address constant MINSU = address(0x1111); // verified counterparty
    address constant YOUNGHEE = address(0x2222); // verified counterparty
    address constant SCAMMER = address(0x6666); // blacklisted
    address constant STRANGER = address(0x7777); // unknown, not blacklisted

    LeviosaDelegate delegate;
    PolicyRegistry policy;
    KrwOracle oracle;
    MockKRW krw;

    uint256 constant TIER0_DAILY = 1_000_000e18; // 100만원
    uint256 constant TIER2_DAILY = 50_000_000e18; // 5천만원

    function setUp() public {
        user = vm.addr(USER_PK);

        oracle = new KrwOracle(address(this));
        krw = new MockKRW(address(this));
        policy = new PolicyRegistry(address(this), oracle);
        delegate = new LeviosaDelegate(policy, SessionScope(address(0)));
        policy.setStepUpSigner(vm.addr(STEP_UP_PK));

        oracle.setFeed(address(krw), 1e18, 18); // 1 KRW token == 1원
        oracle.setFeed(address(0), 5_000_000e18, 18); // 1 ETH == 500만원

        policy.setTierLimits(0, TIER0_DAILY, TIER0_DAILY, 300_000e18);
        policy.setTierLimits(2, TIER2_DAILY, TIER2_DAILY, 1_000_000e18);

        address[] memory krwAssets = new address[](1);
        krwAssets[0] = address(krw);
        policy.setTarget(address(krw), true, krwAssets);
        policy.setCalls(address(krw), Selectors.list(IERC20.transfer.selector, IERC20.approve.selector), true);

        policy.setVerifiedRecipient(MINSU, true);
        policy.setVerifiedRecipient(YOUNGHEE, true);
        policy.setBlacklisted(SCAMMER, true);

        krw.mint(user, 100_000_000e18);
        vm.deal(user, 10 ether);
        vm.deal(RELAYER, 10 ether);

        // Point the EOA's code at the delegate, exactly as the relayer will.
        vm.signAndAttachDelegation(address(delegate), USER_PK);
    }

    // --- helpers -----------------------------------------------------------

    function _acct() internal view returns (LeviosaDelegate) {
        return LeviosaDelegate(payable(user));
    }

    function _transferCall(address to, uint256 amount) internal view returns (LeviosaDelegate.Call[] memory calls) {
        calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(krw),
            value: 0,
            data: abi.encodeCall(IERC20.transfer, (to, amount))
        });
    }

    /// @dev A batch signed by the user and ready for the relayer to submit.
    struct Signed {
        LeviosaDelegate.Call[] calls;
        address[] assets;
        uint256 maxOutflowKrw;
        uint256 nonce;
        uint256 deadline;
        bytes sig;
        bytes stepUp;
    }

    /// @dev Signing and submitting are separate because `vm.expectRevert` binds
    ///      to the very next call — with the two fused, it would latch onto the
    ///      `nonce()` read instead of `execute`.
    function _prepare(LeviosaDelegate.Call[] memory calls, uint256 maxOutflowKrw)
        internal
        view
        returns (Signed memory out)
    {
        out.calls = calls;
        out.assets = new address[](0);
        out.maxOutflowKrw = maxOutflowKrw;
        out.nonce = _acct().nonce();
        out.deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, out.assets, maxOutflowKrw, out.nonce, out.deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        out.sig = abi.encodePacked(r, s, v);
    }

    /// @dev `execute` puts no constraint on `msg.sender` — the signature is what
    ///      authorises it — so the test contract stands in for the relayer.
    function _exec(Signed memory b) internal {
        _acct().execute(b.calls, b.assets, b.maxOutflowKrw, b.nonce, b.deadline, b.sig, b.stepUp);
    }

    /// @dev The same batch, co-signed by the step-up key as the backend does
    ///      after a successful TOTP check.
    function _withStepUp(Signed memory b, uint256 signerPk) internal view returns (Signed memory) {
        bytes32 digest = _acct().hashBatch(b.calls, b.assets, b.maxOutflowKrw, b.nonce, b.deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, _acct().hashStepUp(digest));
        b.stepUp = abi.encodePacked(r, s, v);
        return b;
    }

    /// @dev Limit tests are about limits, not 2FA, so they always co-sign.
    function _send(LeviosaDelegate.Call[] memory calls, uint256 maxOutflowKrw) internal {
        _exec(_withStepUp(_prepare(calls, maxOutflowKrw), STEP_UP_PK));
    }

    // --- delegation --------------------------------------------------------

    function test_delegationDesignatorIsInstalled() public view {
        bytes memory code = user.code;
        assertEq(code.length, 23, "7702 designator is 23 bytes");
        assertEq(bytes3(code), bytes3(0xef0100), "designator prefix");
    }

    // --- happy path --------------------------------------------------------

    function test_transferWithinLimitSucceeds() public {
        _send(_transferCall(YOUNGHEE, 5_600e18), 5_600e18);

        assertEq(krw.balanceOf(YOUNGHEE), 5_600e18);
        assertEq(_acct().nonce(), 1);
        assertEq(_acct().remainingDailyKrw(), TIER0_DAILY - 5_600e18);
    }

    function test_relayerPaysGasNotUser() public {
        uint256 userEthBefore = user.balance;
        _send(_transferCall(MINSU, 10_000e18), 10_000e18);
        assertEq(user.balance, userEthBefore, "user spends no ETH");
    }

    // --- limits ------------------------------------------------------------

    function test_perTxLimitBlocksLargeTransfer() public {
        // 500만원 to the estate agent, at tier 0 (100만원/day).
        Signed memory b = _prepare(_transferCall(MINSU, 5_000_000e18), 5_000_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.PerTxLimitExceeded.selector, 5_000_000e18, TIER0_DAILY)
        );
        _exec(b);
    }

    /// @dev The attack a per-transaction cap alone would miss: split one blocked
    ///      transfer into many allowed ones. The rolling window is what closes it.
    function test_splittingAcrossBatchesStillHitsTheDailyWindow() public {
        _send(_transferCall(MINSU, 600_000e18), 600_000e18);
        _send(_transferCall(MINSU, 300_000e18), 300_000e18);

        Signed memory b = _prepare(_transferCall(MINSU, 200_000e18), 200_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.DailyLimitExceeded.selector, 200_000e18, 100_000e18)
        );
        _exec(b);
    }

    function test_windowResetsAfter24h() public {
        _send(_transferCall(MINSU, 900_000e18), 900_000e18);
        assertEq(_acct().remainingDailyKrw(), 100_000e18);

        vm.warp(block.timestamp + 24 hours + 1);
        assertEq(_acct().remainingDailyKrw(), TIER0_DAILY);
        _send(_transferCall(MINSU, 900_000e18), 900_000e18);
    }

    /// @dev The KYC tier is what lifts the ceiling — this is the on-chain half
    ///      of the demo's "본인인증하면 한도가 5천만원으로 늘어나요".
    function test_tierRaisesLimit() public {
        Signed memory blocked = _prepare(_transferCall(MINSU, 5_000_000e18), 5_000_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.PerTxLimitExceeded.selector, 5_000_000e18, TIER0_DAILY)
        );
        _exec(blocked);

        policy.setTier(user, 2);

        _send(_transferCall(MINSU, 5_000_000e18), 5_000_000e18);
        assertEq(krw.balanceOf(MINSU), 5_000_000e18);
        assertEq(_acct().remainingDailyKrw(), TIER2_DAILY - 5_000_000e18);
    }

    /// @dev An account nobody has set is tier 0, and is held to tier 0's limits.
    function test_unknownAccountIsTierZero() public view {
        assertEq(policy.tierOf(user), 0);
        assertEq(policy.tierOf(STRANGER), 0);
        assertEq(_acct().remainingDailyKrw(), TIER0_DAILY);
    }

    function test_setTierEmits() public {
        vm.expectEmit(address(policy));
        emit PolicyRegistry.TierSet(user, 2);
        policy.setTier(user, 2);
    }

    function test_onlyTheOwnerSetsTiers() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(PolicyRegistry.NotTierWriter.selector, user));
        policy.setTier(user, 3);
        assertEq(policy.tierOf(user), 0);
    }

    /// @dev A tier with no limits configured fails closed: nothing moves.
    function test_unconfiguredTierBlocksEveryOutflow() public {
        policy.setTier(user, 7);
        Signed memory b = _prepare(_transferCall(MINSU, 1e18), 1e18);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TierNotConfigured.selector, uint8(7)));
        _exec(b);
    }

    function test_nativeEthOutflowIsValuedAndCharged() public {
        policy.setVerifiedRecipient(MINSU, true);
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({to: MINSU, value: 0.1 ether, data: ""});

        // 0.1 ETH at 500만원/ETH == 50만원.
        _send(calls, 500_000e18);
        assertEq(MINSU.balance, 0.1 ether);
        assertEq(_acct().remainingDailyKrw(), TIER0_DAILY - 500_000e18);
    }

    // --- counterparty rules ------------------------------------------------

    function test_blacklistedRecipientIsRejected() public {
        policy.setVerifiedRecipient(SCAMMER, true); // even if somehow verified
        Signed memory b = _prepare(_transferCall(SCAMMER, 300_000e18), 300_000e18);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.RecipientBlacklisted.selector, SCAMMER));
        _exec(b);
    }

    function test_verifiedTransferModeBlocksUnknownRecipient() public {
        Signed memory b = _prepare(_transferCall(STRANGER, 1_000e18), 1_000e18);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.RecipientNotVerified.selector, STRANGER));
        _exec(b);
    }

    /// @dev Verified Transfer is a default, not a hard rule; a user who opts out
    ///      can reach arbitrary addresses. Otherwise the account could never
    ///      interact with anything the registry has not seen.
    function test_userCanOptOutOfVerifiedTransfer() public {
        LeviosaDelegate.Call[] memory optOut = new LeviosaDelegate.Call[](1);
        optOut[0] = LeviosaDelegate.Call({
            to: user,
            value: 0,
            data: abi.encodeCall(LeviosaDelegate.setVerifiedTransferMode, (false))
        });
        _send(optOut, 0);
        assertFalse(_acct().verifiedTransferMode());

        _send(_transferCall(STRANGER, 1_000e18), 1_000e18);
        assertEq(krw.balanceOf(STRANGER), 1_000e18);
    }

    function test_optingOutOfVerifiedTransferNeedsStepUp() public {
        LeviosaDelegate.Call[] memory optOut = new LeviosaDelegate.Call[](1);
        optOut[0] = LeviosaDelegate.Call({
            to: user,
            value: 0,
            data: abi.encodeCall(LeviosaDelegate.setVerifiedTransferMode, (false))
        });
        Signed memory b = _prepare(optOut, 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaDelegate.StepUpRequiredFor.selector, LeviosaDelegate.setVerifiedTransferMode.selector
            )
        );
        _exec(b);
    }

    // --- step-up (2FA) -----------------------------------------------------

    /// @dev Tier 0 steps up at 30만원. Below it, the owner signature alone is enough.
    function test_belowStepUpNeedsNoSecondFactor() public {
        _exec(_prepare(_transferCall(MINSU, 299_999e18), 299_999e18));
        assertEq(krw.balanceOf(MINSU), 299_999e18);
    }

    function test_atStepUpWithoutSecondFactorReverts() public {
        Signed memory b = _prepare(_transferCall(MINSU, 300_000e18), 300_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.StepUpRequired.selector, 300_000e18, 300_000e18)
        );
        _exec(b);
    }

    function test_atStepUpWithSecondFactorSucceeds() public {
        _exec(_withStepUp(_prepare(_transferCall(MINSU, 300_000e18), 300_000e18), STEP_UP_PK));
        assertEq(krw.balanceOf(MINSU), 300_000e18);
    }

    function test_stepUpFromWrongKeyReverts() public {
        Signed memory b = _withStepUp(_prepare(_transferCall(MINSU, 500_000e18), 500_000e18), USER_PK);
        vm.expectRevert(LeviosaDelegate.BadStepUpSignature.selector);
        _exec(b);
    }

    /// @dev A step-up approval is bound to one batch digest (and so to one nonce).
    function test_stepUpCannotBeReusedForAnotherBatch() public {
        Signed memory first = _withStepUp(_prepare(_transferCall(MINSU, 400_000e18), 400_000e18), STEP_UP_PK);
        _exec(first);

        Signed memory second = _prepare(_transferCall(MINSU, 400_000e18), 400_000e18);
        second.stepUp = first.stepUp;
        vm.expectRevert(LeviosaDelegate.BadStepUpSignature.selector);
        _exec(second);
    }

    /// @dev With no step-up key configured, nothing at or above the threshold
    ///      can run — the check fails closed.
    function test_stepUpFailsClosedWithoutSigner() public {
        policy.setStepUpSigner(address(0));
        Signed memory b = _withStepUp(_prepare(_transferCall(MINSU, 500_000e18), 500_000e18), STEP_UP_PK);
        vm.expectRevert(LeviosaDelegate.BadStepUpSignature.selector);
        _exec(b);
    }

    /// @dev The threshold is on the *measured* outflow: understating
    ///      `maxOutflowKrw` cannot dodge it (it trips OutflowExceedsDeclared).
    function test_declaredAmountCannotDodgeStepUp() public {
        Signed memory b = _prepare(_transferCall(MINSU, 500_000e18), 100_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.OutflowExceedsDeclared.selector, 500_000e18, 100_000e18)
        );
        _exec(b);
    }

    // --- deposit address book (Upbit) --------------------------------------

    function _registerCall(address account) internal view returns (LeviosaDelegate.Call[] memory calls) {
        calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: user,
            value: 0,
            data: abi.encodeCall(LeviosaDelegate.registerDepositAddress, (account, bytes32("upbit")))
        });
    }

    function test_registeringDepositAddressNeedsStepUp() public {
        Signed memory b = _prepare(_registerCall(STRANGER), 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaDelegate.StepUpRequiredFor.selector, LeviosaDelegate.registerDepositAddress.selector
            )
        );
        _exec(b);
    }

    function test_registeredDepositAddressPassesVerifiedTransfer() public {
        _exec(_withStepUp(_prepare(_registerCall(STRANGER), 0), STEP_UP_PK));
        assertEq(_acct().depositAddressLabel(STRANGER), bytes32("upbit"));

        _exec(_prepare(_transferCall(STRANGER, 100_000e18), 100_000e18));
        assertEq(krw.balanceOf(STRANGER), 100_000e18);
    }

    function test_blacklistedAddressCannotBeRegistered() public {
        Signed memory b = _withStepUp(_prepare(_registerCall(SCAMMER), 0), STEP_UP_PK);
        vm.expectRevert(); // CallFailed(0, InvalidDepositAddress(SCAMMER))
        _exec(b);
    }

    function test_removingDepositAddressNeedsNoStepUp() public {
        _exec(_withStepUp(_prepare(_registerCall(STRANGER), 0), STEP_UP_PK));
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: user,
            value: 0,
            data: abi.encodeCall(LeviosaDelegate.removeDepositAddress, (STRANGER))
        });
        _exec(_prepare(calls, 0));
        assertEq(_acct().depositAddressLabel(STRANGER), bytes32(0));
    }

    /// @dev A batch must not re-enter the account's own execution paths: a
    ///      nested pass would run under a different step-up verdict.
    function test_batchCannotReenterExecutePaths() public {
        LeviosaDelegate.Call[] memory inner = _transferCall(STRANGER, 1_000e18);
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: user,
            value: 0,
            data: abi.encodeCall(LeviosaDelegate.executeSelf, (inner, new address[](0), 1_000e18))
        });
        Signed memory b = _withStepUp(_prepare(calls, 1_000e18), STEP_UP_PK);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.SelfCallNotAllowed.selector, LeviosaDelegate.executeSelf.selector)
        );
        _exec(b);
    }

    function test_callToNonAllowlistedContractIsRejected() public {
        address rogue = address(new RogueToken());
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({to: rogue, value: 0, data: abi.encodeCall(RogueToken.poke, ())});
        Signed memory b = _prepare(calls, 0);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, rogue));
        _exec(b);
    }

    // --- the escapes a balance-only monitor would miss ----------------------

    /// @dev "approve now, drain later" moves no balance during the batch, so
    ///      outflow measurement alone would wave it through.
    function test_danglingApprovalIsRejected() public {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(krw),
            value: 0,
            data: abi.encodeCall(IERC20.approve, (address(krw), type(uint256).max))
        });
        Signed memory b = _prepare(calls, 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                LeviosaDelegate.DanglingApproval.selector, address(krw), address(krw), type(uint256).max
            )
        );
        _exec(b);
    }

    /// @dev The spender is named in calldata and never called, so a check of the
    ///      batch's targets alone would miss it.
    function test_approvalToANamedSpenderCannotSurvive() public {
        address stranger = address(0xBAD1);
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(krw),
            value: 0,
            data: abi.encodeCall(IERC20.approve, (stranger, type(uint256).max))
        });
        Signed memory b = _prepare(calls, 0);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.DanglingApproval.selector, address(krw), stranger, type(uint256).max)
        );
        _exec(b);
    }

    function test_approvalToAnAllowedSpenderSurvives() public {
        address spender = address(0xCAFE);
        policy.setSpender(spender, true);
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(krw),
            value: 0,
            data: abi.encodeCall(IERC20.approve, (spender, 5))
        });
        _exec(_prepare(calls, 0));
        assertEq(krw.allowance(user, spender), 5);
    }

    /// @dev Resetting an old allowance is how a wallet cleans one up.
    function test_clearingAnAllowanceIsAllowed() public {
        address stranger = address(0xBAD1);
        vm.prank(user);
        krw.approve(stranger, 5);

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({
            to: address(krw),
            value: 0,
            data: abi.encodeCall(IERC20.approve, (stranger, 0))
        });
        _exec(_prepare(calls, 0));
        assertEq(krw.allowance(user, stranger), 0);
    }

    /// @dev What the user was shown binds the execution, independent of tier.
    ///      A planner that quietly inflates the amount past the confirmation
    ///      screen reverts even though the tier would have allowed it.
    function test_outflowBeyondWhatUserApprovedReverts() public {
        Signed memory b = _prepare(_transferCall(MINSU, 800_000e18), 10_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.OutflowExceedsDeclared.selector, 800_000e18, 10_000e18)
        );
        _exec(b);
    }

    /// @dev Batching several transfers does not dodge the cap — the effect check
    ///      measures the account's net position, not each call.
    function test_batchedTransfersAreSummed() public {
        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](3);
        for (uint256 i; i < 3; ++i) {
            calls[i] = LeviosaDelegate.Call({
                to: address(krw),
                value: 0,
                data: abi.encodeCall(IERC20.transfer, (MINSU, 400_000e18))
            });
        }
        Signed memory b = _prepare(calls, 1_200_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(LeviosaDelegate.PerTxLimitExceeded.selector, 1_200_000e18, TIER0_DAILY)
        );
        _exec(b);
    }

    // --- signature / replay ------------------------------------------------

    function test_replayIsRejected() public {
        LeviosaDelegate.Call[] memory calls = _transferCall(MINSU, 1_000e18);
        address[] memory assets = new address[](0);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(calls, assets, 1_000e18, 0, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.prank(RELAYER);
        _acct().execute(calls, assets, 1_000e18, 0, deadline, sig, "");

        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BadNonce.selector, 1, 0));
        _acct().execute(calls, assets, 1_000e18, 0, deadline, sig, "");
    }

    /// @dev The relayer holds the batch but must not be able to alter it.
    function test_relayerCannotTamperWithCalls() public {
        LeviosaDelegate.Call[] memory signed = _transferCall(MINSU, 1_000e18);
        address[] memory assets = new address[](0);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = _acct().hashBatch(signed, assets, 1_000e18, 0, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);

        LeviosaDelegate.Call[] memory tampered = _transferCall(MINSU, 900_000e18);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.BadSignature.selector);
        _acct().execute(tampered, assets, 1_000e18, 0, deadline, abi.encodePacked(r, s, v), "");
    }

    function test_expiredBatchIsRejected() public {
        LeviosaDelegate.Call[] memory calls = _transferCall(MINSU, 1_000e18);
        address[] memory assets = new address[](0);
        uint256 deadline = block.timestamp - 1;
        bytes32 digest = _acct().hashBatch(calls, assets, 1_000e18, 0, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, digest);

        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BatchExpired.selector, deadline));
        _acct().execute(calls, assets, 1_000e18, 0, deadline, abi.encodePacked(r, s, v), "");
    }

    function test_thirdPartyCannotCallExecuteSelf() public {
        LeviosaDelegate.Call[] memory calls = _transferCall(MINSU, 1_000e18);
        address[] memory assets = new address[](0);
        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.Unauthorized.selector, RELAYER));
        _acct().executeSelf(calls, assets, 1_000e18);
    }
}

contract RogueToken {
    function poke() external {}
}
