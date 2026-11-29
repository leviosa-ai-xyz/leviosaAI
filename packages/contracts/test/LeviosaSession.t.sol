// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {LeviosaDelegate} from "../src/LeviosaDelegate.sol";
import {PolicyRegistry} from "../src/policy/PolicyRegistry.sol";
import {SessionScope} from "../src/policy/SessionScope.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";
import {MockKRW} from "../src/mocks/MockKRW.sol";
import {Selectors} from "./utils/Selectors.sol";

contract LaunchToken is ERC20 {
    constructor() ERC20("Launch", "LNCH") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Stands in for the launch router: pays the wallet itself.
contract MockTradeVenue {
    LaunchToken public immutable TOKEN;

    constructor(LaunchToken token) {
        TOKEN = token;
    }

    receive() external payable {}

    function buy(uint256 tokensOut) external payable {
        TOKEN.mint(msg.sender, tokensOut);
    }

    function sell(uint256 amount, uint256 ethOut) external {
        TOKEN.transferFrom(msg.sender, address(this), amount);
        (bool ok,) = msg.sender.call{value: ethOut}("");
        require(ok);
    }

    /// @dev On the allowlist, off the scope: a function a key must not reach.
    function sweepTo(address to) external payable {
        (bool ok,) = to.call{value: msg.value}("");
        require(ok);
    }
}

contract LeviosaSessionTest is Test {
    uint256 constant USER_PK = 0xA11CE;
    uint256 constant OTHER_USER_PK = 0xB0B;
    uint256 constant KEY_PK = 0x5E55;
    uint256 constant OTHER_KEY_PK = 0x5E56;
    uint256 constant STEP_UP_PK = 0x2FA;

    address user;
    address otherUser;
    address key;
    address otherKey;

    address constant RELAYER = address(0xBEEF);
    address constant THIEF = address(0x6666);

    uint256 constant ETH_KRW = 5_000_000e18; // 1 ETH == 500만원
    uint128 constant PER_TX = 100_000e18; // 0.02 ETH
    uint128 constant DAILY = 250_000e18; // 0.05 ETH, under tier 0's step-up
    uint256 constant STEP_UP = 300_000e18;

    LeviosaDelegate delegate;
    PolicyRegistry policy;
    SessionScope scope;
    KrwOracle oracle;
    MockKRW krw;
    LaunchToken token;
    MockTradeVenue venue;

    function setUp() public {
        vm.warp(1_800_000_000);
        user = vm.addr(USER_PK);
        otherUser = vm.addr(OTHER_USER_PK);
        key = vm.addr(KEY_PK);
        otherKey = vm.addr(OTHER_KEY_PK);

        oracle = new KrwOracle(address(this));
        krw = new MockKRW(address(this));
        policy = new PolicyRegistry(address(this), oracle);
        scope = new SessionScope(address(this));
        delegate = new LeviosaDelegate(policy, scope);
        policy.setStepUpSigner(vm.addr(STEP_UP_PK));

        oracle.setFeed(address(krw), 1e18, 18);
        oracle.setFeed(address(0), ETH_KRW, 18);
        policy.setTierLimits(0, 1_000_000e18, 1_000_000e18, STEP_UP);

        token = new LaunchToken();
        venue = new MockTradeVenue(token);
        vm.deal(address(venue), 10 ether);

        address[] memory krwAssets = new address[](1);
        krwAssets[0] = address(krw);
        policy.setTarget(address(krw), true, krwAssets);
        policy.setTarget(address(venue), true, new address[](0));
        policy.setSpender(address(venue), true);
        policy.setCalls(address(krw), Selectors.list(IERC20.transfer.selector, IERC20.approve.selector), true);
        policy.setCalls(address(venue), Selectors.list(MockTradeVenue.buy.selector, MockTradeVenue.sell.selector), true);

        scope.setCall(address(venue), MockTradeVenue.buy.selector, true);
        scope.setCall(address(venue), MockTradeVenue.sell.selector, true);

        krw.mint(user, 100_000_000e18);
        vm.deal(user, 10 ether);
        vm.deal(otherUser, 10 ether);
        vm.deal(RELAYER, 10 ether);

        vm.signAndAttachDelegation(address(delegate), USER_PK);
        vm.signAndAttachDelegation(address(delegate), OTHER_USER_PK);
    }

    // --- helpers -----------------------------------------------------------

    function _acct() internal view returns (LeviosaDelegate) {
        return LeviosaDelegate(payable(user));
    }

    function _one(address to, uint256 value, bytes memory data)
        internal
        pure
        returns (LeviosaDelegate.Call[] memory calls)
    {
        calls = new LeviosaDelegate.Call[](1);
        calls[0] = LeviosaDelegate.Call({to: to, value: value, data: data});
    }

    function _buy(uint256 eth) internal view returns (LeviosaDelegate.Call[] memory) {
        return _one(address(venue), eth, abi.encodeCall(MockTradeVenue.buy, (1e18)));
    }

    function _rsv(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Runs a batch the owner signed, as the relayer would.
    function _owner(LeviosaDelegate.Call[] memory calls, bytes memory stepUp) internal {
        LeviosaDelegate acct = _acct();
        uint256 nonce = acct.nonce();
        uint256 deadline = block.timestamp + 60;
        address[] memory assets = new address[](0);
        bytes memory signature = _rsv(USER_PK, acct.hashBatch(calls, assets, type(uint128).max, nonce, deadline));
        vm.prank(RELAYER);
        acct.execute(calls, assets, type(uint128).max, nonce, deadline, signature, stepUp);
    }

    /// @dev The helpers read the chain first, so the expectation goes right before the call.
    function _ownerReverts(LeviosaDelegate.Call[] memory calls, bytes memory reason) internal {
        LeviosaDelegate acct = _acct();
        uint256 nonce = acct.nonce();
        uint256 deadline = block.timestamp + 60;
        address[] memory assets = new address[](0);
        bytes memory signature = _rsv(USER_PK, acct.hashBatch(calls, assets, type(uint128).max, nonce, deadline));
        vm.prank(RELAYER);
        vm.expectRevert(reason);
        acct.execute(calls, assets, type(uint128).max, nonce, deadline, signature, "");
    }

    function _grantCall(address sessionKey, uint64 expiresAt, uint128 perTx, uint128 daily)
        internal
        view
        returns (LeviosaDelegate.Call[] memory)
    {
        return _one(user, 0, abi.encodeCall(LeviosaDelegate.grantSession, (sessionKey, expiresAt, perTx, daily)));
    }

    function _grantReverts(address sessionKey, uint64 expiresAt) internal {
        _ownerReverts(
            _grantCall(sessionKey, expiresAt, PER_TX, DAILY),
            abi.encodeWithSelector(
                LeviosaDelegate.CallFailed.selector,
                0,
                abi.encodeWithSelector(LeviosaDelegate.InvalidSession.selector, sessionKey, expiresAt)
            )
        );
    }

    function _grant(address sessionKey, uint64 expiresAt, uint128 perTx, uint128 daily) internal {
        _owner(_one(user, 0, abi.encodeCall(LeviosaDelegate.grantSession, (sessionKey, expiresAt, perTx, daily))), "");
    }

    function _grantDefault() internal {
        _grant(key, uint64(block.timestamp + 1 days), PER_TX, DAILY);
    }

    function _signSession(uint256 pk, address named, LeviosaDelegate.Call[] memory calls, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _rsv(pk, _acct().hashSessionBatch(named, calls, nonce, deadline));
    }

    function _nonce() internal view returns (uint256) {
        return _acct().currentSession().nonce;
    }

    /// @dev Runs a batch the session key signed, as the relayer would.
    function _fire(LeviosaDelegate.Call[] memory calls) internal {
        uint256 nonce = _nonce();
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, nonce, deadline);
        vm.prank(RELAYER);
        _acct().executeSession(calls, nonce, deadline, signature);
    }

    function _fireReverts(LeviosaDelegate.Call[] memory calls, bytes memory reason) internal {
        uint256 nonce = _nonce();
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, nonce, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(reason);
        _acct().executeSession(calls, nonce, deadline, signature);
    }

    // --- granting ----------------------------------------------------------

    function test_grantBelowStepUpTakesOneSignature() public {
        _grantDefault();
        LeviosaDelegate.Session memory session = _acct().currentSession();
        assertEq(session.key, key);
        assertEq(session.maxPerTxKrw, PER_TX);
        assertEq(session.maxDailyKrw, DAILY);
        assertEq(_acct().remainingSessionKrw(), DAILY);
    }

    function test_grantAtStepUpNeedsSecondFactor() public {
        _ownerReverts(
            _grantCall(key, uint64(block.timestamp + 1 days), PER_TX, uint128(STEP_UP)),
            abi.encodeWithSelector(LeviosaDelegate.StepUpRequiredFor.selector, LeviosaDelegate.grantSession.selector)
        );
    }

    function test_grantAtStepUpPassesWithSecondFactor() public {
        LeviosaDelegate acct = _acct();
        LeviosaDelegate.Call[] memory calls = _one(
            user,
            0,
            abi.encodeCall(LeviosaDelegate.grantSession, (key, uint64(block.timestamp + 1 days), PER_TX, uint128(STEP_UP)))
        );
        uint256 nonce = acct.nonce();
        uint256 deadline = block.timestamp + 60;
        address[] memory assets = new address[](0);
        bytes32 digest = acct.hashBatch(calls, assets, type(uint128).max, nonce, deadline);
        bytes memory signature = _rsv(USER_PK, digest);
        bytes memory stepUp = _rsv(STEP_UP_PK, acct.hashStepUp(digest));
        vm.prank(RELAYER);
        acct.execute(calls, assets, type(uint128).max, nonce, deadline, signature, stepUp);
        assertEq(acct.currentSession().maxDailyKrw, STEP_UP);
    }

    function test_grantRefusesAForeverKey() public {
        _grantReverts(key, uint64(block.timestamp + 31 days));
    }

    function test_grantRefusesTheZeroKey() public {
        _grantReverts(address(0), uint64(block.timestamp + 1 days));
    }

    function test_grantRefusesAnExpiredKey() public {
        _grantReverts(key, uint64(block.timestamp));
    }

    function test_nobodyElseCanGrant() public {
        vm.prank(THIEF);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.Unauthorized.selector, THIEF));
        _acct().grantSession(THIEF, uint64(block.timestamp + 1 days), PER_TX, DAILY);
    }

    function test_aNewGrantReplacesTheOldKey() public {
        _grantDefault();
        _grant(otherKey, uint64(block.timestamp + 1 days), PER_TX, DAILY);

        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 nonce = _nonce();
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, nonce, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.BadSignature.selector);
        _acct().executeSession(calls, nonce, deadline, signature);
    }

    function test_aNewGrantCannotRefillTheDay() public {
        _grantDefault();
        _fire(_buy(0.02 ether));
        _fire(_buy(0.02 ether));
        _grant(otherKey, uint64(block.timestamp + 1 days), PER_TX, DAILY);

        assertEq(_acct().currentSession().spentKrw, 200_000e18);
        assertEq(_acct().remainingSessionKrw(), DAILY - 200_000e18);
    }

    // --- firing ------------------------------------------------------------

    function test_keyBuysForTheWallet() public {
        _grantDefault();
        uint256 balanceBefore = user.balance;
        _fire(_buy(0.01 ether));

        assertEq(token.balanceOf(user), 1e18);
        assertEq(user.balance, balanceBefore - 0.01 ether);
        assertEq(_acct().currentSession().spentKrw, 50_000e18);
        assertEq(_nonce(), 1);
    }

    function test_keySellsWithExactApproval() public {
        _grantDefault();
        _fire(_buy(0.01 ether));

        LeviosaDelegate.Call[] memory calls = new LeviosaDelegate.Call[](2);
        calls[0] = LeviosaDelegate.Call({
            to: address(token),
            value: 0,
            data: abi.encodeCall(IERC20.approve, (address(venue), 1e18))
        });
        calls[1] = LeviosaDelegate.Call({
            to: address(venue),
            value: 0,
            data: abi.encodeCall(MockTradeVenue.sell, (1e18, 0.009 ether))
        });
        uint256 balanceBefore = user.balance;
        _fire(calls);

        assertEq(token.balanceOf(user), 0);
        assertEq(user.balance, balanceBefore + 0.009 ether);
        // ETH came in, so nothing was spent.
        assertEq(_acct().currentSession().spentKrw, 50_000e18);
    }

    function test_firingDoesNotTouchTheOwnersNonce() public {
        _grantDefault();
        uint256 ownerNonce = _acct().nonce();
        _fire(_buy(0.01 ether));
        assertEq(_acct().nonce(), ownerNonce);
    }

    function test_ownerBatchDoesNotTouchTheKeysNonce() public {
        _grantDefault();
        _fire(_buy(0.01 ether));
        uint256 sessionNonce = _nonce();
        _owner(_one(user, 0, abi.encodeCall(LeviosaDelegate.removeDepositAddress, (THIEF))), "");
        assertEq(_nonce(), sessionNonce);
    }

    function test_anyoneMaySubmitWhatTheKeySigned() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(THIEF);
        _acct().executeSession(calls, 0, deadline, signature);
        assertEq(token.balanceOf(user), 1e18);
    }

    function test_firingCountsAgainstTheAccountsOwnDay() public {
        _grantDefault();
        uint256 before = _acct().remainingDailyKrw();
        _fire(_buy(0.01 ether));
        assertEq(_acct().remainingDailyKrw(), before - 50_000e18);
    }

    // --- ceilings ----------------------------------------------------------

    function test_refusesOutflowAboveThePerBatchCeiling() public {
        _grantDefault();
        _fireReverts(
            _buy(0.03 ether),
            abi.encodeWithSelector(LeviosaDelegate.OutflowExceedsDeclared.selector, 150_000e18, uint256(PER_TX))
        );
    }

    function test_refusesAboveTheDailyCeiling() public {
        _grantDefault();
        _fire(_buy(0.02 ether));
        _fire(_buy(0.02 ether));
        _fireReverts(
            _buy(0.02 ether),
            abi.encodeWithSelector(LeviosaDelegate.SessionDailyLimitExceeded.selector, 100_000e18, 50_000e18)
        );
    }

    function test_theDayResets() public {
        _grant(key, uint64(block.timestamp + 3 days), PER_TX, DAILY);
        _fire(_buy(0.02 ether));
        _fire(_buy(0.02 ether));
        vm.warp(block.timestamp + 1 days);
        assertEq(_acct().remainingSessionKrw(), DAILY);
        _fire(_buy(0.02 ether));
        assertEq(_acct().currentSession().spentKrw, 100_000e18);
    }

    function test_aBatchAtStepUpNeedsItsOwner() public {
        // A key whose own ceilings would allow it still may not pass the threshold.
        _owner(
            _one(
                user,
                0,
                abi.encodeCall(
                    LeviosaDelegate.grantSession, (key, uint64(block.timestamp + 1 days), uint128(STEP_UP), uint128(STEP_UP - 1))
                )
            ),
            ""
        );
        _fireReverts(
            _buy(0.06 ether), abi.encodeWithSelector(LeviosaDelegate.StepUpRequired.selector, STEP_UP, STEP_UP)
        );
    }

    // --- dead keys ---------------------------------------------------------

    function test_noSessionNoFiring() public {
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.NoActiveSession.selector);
        _acct().executeSession(calls, 0, deadline, signature);
    }

    function test_expiredKeyStops() public {
        _grantDefault();
        vm.warp(block.timestamp + 1 days + 1);
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.NoActiveSession.selector);
        _acct().executeSession(calls, 0, deadline, signature);
        assertEq(_acct().remainingSessionKrw(), 0);
    }

    function test_killSwitchStopsTheKey() public {
        _grantDefault();
        _owner(_one(user, 0, abi.encodeCall(LeviosaDelegate.revokeSession, ())), "");
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.NoActiveSession.selector);
        _acct().executeSession(calls, 0, deadline, signature);
    }

    function test_oldSignaturesStayDeadAfterRegrant() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 3 days;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        _acct().executeSession(calls, 0, deadline, signature);

        _owner(_one(user, 0, abi.encodeCall(LeviosaDelegate.revokeSession, ())), "");
        _grantDefault();

        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BadNonce.selector, 3, 0));
        _acct().executeSession(calls, 0, deadline, signature);
    }

    /// A batch signed and never sent does not come back when the same key is granted again.
    function test_unsentBatchStaysDeadAfterRevokeAndRegrant() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 3 days;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);

        _owner(_one(user, 0, abi.encodeCall(LeviosaDelegate.revokeSession, ())), "");
        _grantDefault();

        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BadNonce.selector, 2, 0));
        _acct().executeSession(calls, 0, deadline, signature);
    }

    /// Nor when the key ran out and was granted again without a revoke.
    function test_unsentBatchStaysDeadAfterExpiryAndRegrant() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 30 days;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);

        vm.warp(_acct().currentSession().expiresAt + 1);
        _grantDefault();

        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BadNonce.selector, 1, 0));
        _acct().executeSession(calls, 0, deadline, signature);
    }

    function test_replayFails() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.startPrank(RELAYER);
        _acct().executeSession(calls, 0, deadline, signature);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BadNonce.selector, 1, 0));
        _acct().executeSession(calls, 0, deadline, signature);
        vm.stopPrank();
    }

    function test_expiredBatchFails() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp - 1;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.BatchExpired.selector, deadline));
        _acct().executeSession(calls, 0, deadline, signature);
    }

    function test_signatureForOneAccountIsWorthlessOnAnother() public {
        _grantDefault();
        // The same key, granted by a second wallet: the domain names the account.
        LeviosaDelegate other = LeviosaDelegate(payable(otherUser));
        LeviosaDelegate.Call[] memory grant =
            _one(otherUser, 0, abi.encodeCall(LeviosaDelegate.grantSession, (key, uint64(block.timestamp + 1 days), PER_TX, DAILY)));
        uint256 deadline = block.timestamp + 60;
        address[] memory assets = new address[](0);
        bytes memory granted = _rsv(OTHER_USER_PK, other.hashBatch(grant, assets, type(uint128).max, 0, deadline));
        vm.prank(RELAYER);
        other.execute(grant, assets, type(uint128).max, 0, deadline, granted, "");

        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.BadSignature.selector);
        other.executeSession(calls, 0, deadline, signature);
    }

    function test_wrongKeyFails() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls = _buy(0.01 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(OTHER_KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(LeviosaDelegate.BadSignature.selector);
        _acct().executeSession(calls, 0, deadline, signature);
    }

    // --- what a key cannot reach -------------------------------------------

    function _assertRefused(LeviosaDelegate.Call[] memory calls, bytes4 selector) internal {
        uint256 nonce = _nonce();
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, nonce, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.SessionCallNotAllowed.selector, calls[0].to, selector));
        _acct().executeSession(calls, nonce, deadline, signature);
    }

    function test_cannotMoveProtectedAssets() public {
        _grantDefault();
        _assertRefused(_one(address(krw), 0, abi.encodeCall(IERC20.transfer, (THIEF, 1e18))), IERC20.transfer.selector);
    }

    function test_cannotApproveProtectedAssets() public {
        _grantDefault();
        _assertRefused(
            _one(address(krw), 0, abi.encodeCall(IERC20.approve, (address(venue), 1e18))), IERC20.approve.selector
        );
    }

    function test_cannotSendEth() public {
        _grantDefault();
        _assertRefused(_one(THIEF, 0.001 ether, ""), bytes4(0));
    }

    function test_cannotReachAFunctionOffTheScope() public {
        _grantDefault();
        _assertRefused(
            _one(address(venue), 0.001 ether, abi.encodeCall(MockTradeVenue.sweepTo, (THIEF))),
            MockTradeVenue.sweepTo.selector
        );
    }

    function test_cannotGrantItselfMore() public {
        _grantDefault();
        _assertRefused(
            _one(
                user,
                0,
                abi.encodeCall(LeviosaDelegate.grantSession, (key, uint64(block.timestamp + 2 days), PER_TX, DAILY))
            ),
            LeviosaDelegate.grantSession.selector
        );
    }

    function test_cannotChangeAccountSettings() public {
        _grantDefault();
        _assertRefused(
            _one(user, 0, abi.encodeCall(LeviosaDelegate.setVerifiedTransferMode, (false))),
            LeviosaDelegate.setVerifiedTransferMode.selector
        );
    }

    function test_cannotReenterTheAccount() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory inner = _buy(0.01 ether);
        _assertRefused(
            _one(user, 0, abi.encodeCall(LeviosaDelegate.executeSelf, (inner, new address[](0), 0))),
            LeviosaDelegate.executeSelf.selector
        );
    }

    function test_cannotApproveALaunchTokenToAStranger() public {
        _grantDefault();
        LeviosaDelegate.Call[] memory calls =
            _one(address(token), 0, abi.encodeCall(IERC20.approve, (THIEF, type(uint256).max)));
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, 0, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, address(token)));
        _acct().executeSession(calls, 0, deadline, signature);
    }

    function test_cannotTransferALaunchToken() public {
        _grantDefault();
        _fire(_buy(0.01 ether));
        LeviosaDelegate.Call[] memory calls = _one(address(token), 0, abi.encodeCall(IERC20.transfer, (THIEF, 1e18)));
        uint256 nonce = _nonce();
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _signSession(KEY_PK, key, calls, nonce, deadline);
        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(LeviosaDelegate.TargetNotAllowed.selector, address(token)));
        _acct().executeSession(calls, nonce, deadline, signature);
    }

    function testFuzz_aKeyOnlyReachesTheScope(bytes4 selector) public {
        vm.assume(selector != MockTradeVenue.buy.selector && selector != MockTradeVenue.sell.selector);
        _grantDefault();
        _assertRefused(_one(address(venue), 0, abi.encodePacked(selector, uint256(1))), selector);
    }

    function testFuzz_spendingNeverPassesTheDay(uint64[6] memory sizes) public {
        _grantDefault();
        uint256 spent;
        for (uint256 i; i < sizes.length; ++i) {
            uint256 eth = bound(uint256(sizes[i]), 1, 0.02 ether);
            uint256 nonce = _nonce();
            uint256 deadline = block.timestamp + 60;
            LeviosaDelegate.Call[] memory calls = _buy(eth);
            bytes memory signature = _signSession(KEY_PK, key, calls, nonce, deadline);
            vm.prank(RELAYER);
            try _acct().executeSession(calls, nonce, deadline, signature) {
                spent += (eth * ETH_KRW) / 1e18;
            } catch {}
        }
        assertLe(spent, DAILY);
        assertEq(_acct().currentSession().spentKrw, spent);
    }
}
