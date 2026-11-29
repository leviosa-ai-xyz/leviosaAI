// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {PolicyRegistry} from "./policy/PolicyRegistry.sol";
import {SessionScope} from "./policy/SessionScope.sol";

/// @title LeviosaDelegate
/// @notice EIP-7702 delegate that turns a plain EOA into a policy-enforcing
///         account, so an LLM-authored batch can be executed — with gas paid
///         by a relayer — without trusting the LLM.
///
/// @dev The enforcement is **effect-based**, not shape-based. Checking that the
///      calldata "looks like a transfer of X" is unclosable: a batch can reach
///      the same end state through a multicall, through an `approve` that a
///      later transaction drains, or through a protocol call that moves funds
///      as a side effect. So instead of inspecting intent, this contract
///      snapshots balances, runs the whole batch, and then measures what
///      actually left the account. If the measured outflow breaks the policy,
///      everything reverts atomically.
///
///      Four complementary rules close the obvious escapes:
///        1. Net outflow across every observed asset, valued in KRW, must fit
///           inside both the per-batch and the daily tier limit. The daily limit
///           is the most that can leave at once, and what has left comes back
///           evenly over 24h, so splitting one large transfer into many small
///           batches, or timing them around a reset, gains nothing.
///        2. Calls may only target allowlisted contracts, and only the functions
///           listed for each: a function that moves funds or grants an allowance
///           under another name is unreachable until it has been read and listed.
///           Each target declares which assets it can move. The observed-asset set is
///           the union of those declarations, so a batch cannot quietly drain a
///           token it never put on the list. The one exception is an `approve`
///           to an allowlisted spender on any token, which is how a launchpad
///           token, never itself listed, gets sold. Such a token has no price
///           here, so its outflow is not measured. What bounds it is the spender
///           list, which holds only contracts that pay the wallet itself, never
///           one that takes a free recipient.
///        3. No non-zero ERC-20 allowance may survive the batch except to
///           allowlisted spenders — otherwise "approve now, drain later" would
///           slip past the outflow measurement entirely. That covers every
///           spender an `approve` names, not only the contracts a batch calls.
///        4. Step-up: a batch that takes the outflow measured since the last
///           second factor to the tier's `stepUpKrw` (that sum drains over 24h at
///           the same rate), or that loosens the account's own safety settings
///           (registering a deposit address, switching Verified Transfer off),
///           needs a co-signature from the policy's step-up key. That key only
///           signs after the user passes a second factor, so a leaked session
///           or a compromised frontend cannot move large amounts alone.
///
///      Two ways in, same checks:
///        - `execute`: a relayer submits an EIP-712 signed batch directly.
///        - `executeSession`: a relayer submits a batch signed by the one session
///          key the account granted, so a limit order can fire while its owner
///          is offline. The key reaches only what {SessionScope} lists, within
///          its own per-batch and 24h ceilings and before its expiry, on top of
///          every rule above. It never gets step-up.
///
///      What a session key cannot be stopped from doing is trading badly. It may
///      name a floor of zero, so a stolen key can sell a launch token into a pool
///      its thief built, and spend up to its daily ceiling on a token of theirs.
///      Protected assets stay out of its reach, and its loss in ETH is capped.
///
///      What this cannot do: the EOA key is still the root of the account. A
///      holder of that key can send an ordinary transaction that never enters
///      this contract. The guarantees here bind every path the Leviosa backend
///      serves (relayer, session keys), not the raw key.
///
/// @custom:security Reviewed with an AI model, not audited by a firm. Testnet
///                  only; see the deploy script's guard.
contract LeviosaDelegate is EIP712, ReentrancyGuardTransient {
    using ECDSA for bytes32;

    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    /// @notice The key an account lets trade for it while it is offline.
    /// @param key Its address. Zero means no session: never granted, or revoked.
    /// @param expiresAt Unix seconds.
    /// @param windowStart When `spentKrw` was last brought up to date.
    /// @param nonce The key's own sequence, apart from the account's, so an order
    ///        that fires cannot invalidate a batch the owner is signing.
    /// @param maxPerTxKrw Ceiling on one batch, in KRW (18dp).
    /// @param maxDailyKrw The most the key can spend at once, in KRW (18dp). What
    ///        it spends comes back evenly over 24h.
    /// @param spentKrw What is used of that ceiling. Outlives a new grant, so
    ///        granting again cannot refill it.
    struct Session {
        address key;
        uint64 expiresAt;
        uint64 windowStart;
        uint64 nonce;
        uint128 maxPerTxKrw;
        uint128 maxDailyKrw;
        uint128 spentKrw;
    }

    /// @dev ERC-7201 namespaced storage. The EOA's storage is shared with any
    ///      other delegate it has ever pointed at, so a plain `uint256 nonce` at
    ///      slot 0 would collide with whatever lived there before. New fields go
    ///      at the end so an account that upgrades its delegation keeps its state.
    /// @custom:storage-location erc7201:leviosa.storage.delegate
    struct DelegateStorage {
        uint256 nonce;
        /// @dev When `spentKrw` and `unsteppedKrw` were last brought up to date.
        uint64 windowStart;
        /// @dev What is used of the daily limit, as of `windowStart`.
        uint256 spentKrw;
        /// @dev Inverted so the zero-value default means Verified Transfer is ON.
        bool verifiedTransferDisabled;
        /// @dev The user's own exchange deposit addresses (e.g. Upbit), keyed to
        ///      a non-zero label. Accepted as recipients under Verified Transfer.
        mapping(address => bytes32) depositBook;
        /// @dev One at a time. Each grant replaces the last, so the step-up check
        ///      on a grant bounds everything a session can spend.
        Session session;
        /// @dev Outflow since the last batch that carried a second factor, as of
        ///      `windowStart`. Drains at `stepUpKrw` per 24h.
        uint256 unsteppedKrw;
    }

    bytes32 private constant _STORAGE_SLOT =
        keccak256(abi.encode(uint256(keccak256("leviosa.storage.delegate")) - 1)) & ~bytes32(uint256(0xff));

    bytes32 private constant _CALL_TYPEHASH = keccak256("Call(address to,uint256 value,bytes data)");
    bytes32 private constant _BATCH_TYPEHASH = keccak256(
        "Batch(Call[] calls,address[] assets,uint256 maxOutflowKrw,uint256 nonce,uint256 deadline)Call(address to,uint256 value,bytes data)"
    );
    bytes32 private constant _SESSION_BATCH_TYPEHASH = keccak256(
        "SessionBatch(address key,Call[] calls,uint256 nonce,uint256 deadline)Call(address to,uint256 value,bytes data)"
    );
    /// @dev `digest` is the batch digest, which already commits to the calls,
    ///      the nonce and the chain, so a step-up approval cannot be replayed.
    bytes32 private constant _STEP_UP_TYPEHASH = keccak256("StepUp(bytes32 digest)");

    uint64 public constant WINDOW = 24 hours;
    uint256 public constant MAX_CALLS = 8;
    /// @notice The longest a session can last. Nothing runs unattended for good.
    uint64 public constant MAX_SESSION_LIFETIME = 30 days;

    /// @dev Sentinel for native ETH. {KrwOracle} prices it under the same key.
    address private constant NATIVE = address(0);

    PolicyRegistry public immutable POLICY;
    /// @notice What a session key may call.
    SessionScope public immutable SCOPE;

    error BatchExpired(uint256 deadline);
    error BadNonce(uint256 expected, uint256 provided);
    error BadSignature();
    error BadStepUpSignature();
    error StepUpRequired(uint256 outflowKrw, uint256 thresholdKrw);
    error StepUpRequiredFor(bytes4 selector);
    error TooManyCalls(uint256 count);
    error TooManyAssets(uint256 count);
    error TargetNotAllowed(address target);
    error CallNotAllowed(address target, bytes4 selector);
    error MalformedCall(address target, bytes4 selector);
    error SelfCallNotAllowed(bytes4 selector);
    error RecipientBlacklisted(address recipient);
    error RecipientNotVerified(address recipient);
    error TierNotConfigured(uint8 tier);
    error PerTxLimitExceeded(uint256 outflowKrw, uint256 limitKrw);
    error DailyLimitExceeded(uint256 outflowKrw, uint256 remainingKrw);
    error OutflowExceedsDeclared(uint256 outflowKrw, uint256 declaredKrw);
    error DanglingApproval(address asset, address spender, uint256 allowance);
    error CallFailed(uint256 index, bytes reason);
    error Unauthorized(address caller);
    error InvalidDepositAddress(address account);
    error InvalidSession(address key, uint64 expiresAt);
    error NoActiveSession();
    error SessionCallNotAllowed(address target, bytes4 selector);
    error SessionDailyLimitExceeded(uint256 outflowKrw, uint256 remainingKrw);

    /// @param opHash The batch digest, or the nonce on the self path.
    event BatchExecuted(bytes32 indexed opHash, uint256 outflowKrw, uint256 spentKrwInWindow, uint8 tier, bool steppedUp);
    event VerifiedTransferModeSet(bool enabled);
    event DepositAddressRegistered(address indexed account, bytes32 label);
    event DepositAddressRemoved(address indexed account);
    event SessionGranted(address indexed key, uint64 expiresAt, uint128 maxPerTxKrw, uint128 maxDailyKrw);
    event SessionRevoked(address indexed key);
    event SessionExecuted(address indexed key, bytes32 indexed digest, uint256 outflowKrw, uint256 spentKrwInWindow);

    modifier onlySelf() {
        if (msg.sender != address(this)) revert Unauthorized(msg.sender);
        _;
    }

    constructor(PolicyRegistry policy, SessionScope scope) EIP712("LeviosaDelegate", "1") {
        POLICY = policy;
        SCOPE = scope;
    }

    receive() external payable {}

    // --- relayer path ------------------------------------------------------

    /// @notice Relayer-submitted batch. The relayer pays gas; the EOA authorises
    ///         the batch with an EIP-712 signature, so the relayer can neither
    ///         alter the calls nor replay them.
    /// @param assets Extra assets to measure on top of those the targets declare.
    /// @param maxOutflowKrw What the user was shown and agreed to, in KRW (18dp).
    ///        A batch that moves more than this reverts even if the tier would
    ///        have allowed it — this is what makes the confirmation screen binding.
    /// @param stepUpSignature Co-signature of the step-up key over the batch
    ///        digest, or empty when the batch does not need step-up.
    function execute(
        Call[] calldata calls,
        address[] calldata assets,
        uint256 maxOutflowKrw,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature,
        bytes calldata stepUpSignature
    ) external payable nonReentrant {
        if (block.timestamp > deadline) revert BatchExpired(deadline);

        DelegateStorage storage $ = _storage();
        if (nonce != $.nonce) revert BadNonce($.nonce, nonce);

        bytes32 digest = hashBatch(calls, assets, maxOutflowKrw, nonce, deadline);
        if (digest.recover(signature) != address(this)) revert BadSignature();

        $.nonce = nonce + 1;
        _run(calls, assets, maxOutflowKrw, _verifyStepUp(digest, stepUpSignature), false, digest);
    }

    /// @notice Batch submitted by the EOA itself (a normal type-4 self-call).
    ///         No signature needed — the EVM already proved the sender — and no
    ///         step-up either: the raw key is the root of the account and could
    ///         bypass this contract entirely, so demanding a co-signature here
    ///         would only be theatre.
    function executeSelf(Call[] calldata calls, address[] calldata assets, uint256 maxOutflowKrw)
        external
        payable
        onlySelf
        nonReentrant
    {
        DelegateStorage storage $ = _storage();
        uint256 n = $.nonce;
        unchecked {
            $.nonce = n + 1;
        }
        _run(calls, assets, maxOutflowKrw, true, false, bytes32(n));
    }

    // --- session path ------------------------------------------------------

    /// @notice Relayer-submitted batch signed by the account's session key, for a
    ///         trade its owner set up and is not online to sign.
    /// @dev The key's per-batch ceiling stands in for the amount a user would have
    ///      agreed to. Step-up stays false: a batch at the tier's threshold needs
    ///      its owner, whatever the key's own ceilings say. What a key spends
    ///      counts toward the owner's next second factor, but is held to that
    ///      threshold one batch at a time, so the owner's own spending cannot
    ///      stop an order from firing.
    function executeSession(Call[] calldata calls, uint256 nonce, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
    {
        if (block.timestamp > deadline) revert BatchExpired(deadline);

        Session storage session = _storage().session;
        address key = session.key;
        if (key == address(0) || block.timestamp > session.expiresAt) revert NoActiveSession();
        if (nonce != session.nonce) revert BadNonce(session.nonce, nonce);

        bytes32 digest = hashSessionBatch(key, calls, nonce, deadline);
        if (digest.recover(signature) != key) revert BadSignature();

        session.nonce = uint64(nonce + 1);
        _checkSessionCalls(calls);
        uint256 outflowKrw = _run(calls, new address[](0), session.maxPerTxKrw, false, true, digest);
        _chargeSession(session, outflowKrw);
        emit SessionExecuted(key, digest, outflowKrw, session.spentKrw);
    }

    // --- account settings (self-calls only) --------------------------------

    /// @notice Verified Transfer restricts plain transfers to known-good
    ///         recipients. It is a default, not a hard rule — a user who wants
    ///         to send to an arbitrary address can switch it off (with step-up),
    ///         otherwise the account could never touch a contract the registry
    ///         has not seen.
    function setVerifiedTransferMode(bool enabled) external onlySelf {
        _storage().verifiedTransferDisabled = !enabled;
        emit VerifiedTransferModeSet(enabled);
    }

    /// @notice Adds one of the user's own exchange deposit addresses (an Upbit
    ///         KRW/ETH deposit address, say) to the account's book, so deposits
    ///         to it pass Verified Transfer. Reached from a batch only with
    ///         step-up: this is exactly the setting a phisher would want changed.
    function registerDepositAddress(address account, bytes32 label) external onlySelf {
        if (account == address(0) || account == address(this) || label == bytes32(0) || POLICY.blacklisted(account)) {
            revert InvalidDepositAddress(account);
        }
        _storage().depositBook[account] = label;
        emit DepositAddressRegistered(account, label);
    }

    /// @notice Removing an address only tightens the account, so no step-up.
    function removeDepositAddress(address account) external onlySelf {
        delete _storage().depositBook[account];
        emit DepositAddressRemoved(account);
    }

    /// @notice Lets `key` trade for this account until `expiresAt`, replacing any
    ///         key before it. Reached from a batch with step-up once the daily
    ///         ceiling reaches the tier's threshold: a key that can spend that much
    ///         holds what the second factor guards.
    function grantSession(address key, uint64 expiresAt, uint128 maxPerTxKrw, uint128 maxDailyKrw) external onlySelf {
        if (
            key == address(0) || key == address(this) || expiresAt <= block.timestamp
                || expiresAt > block.timestamp + MAX_SESSION_LIFETIME
        ) revert InvalidSession(key, expiresAt);

        Session storage session = _storage().session;
        // A batch signed under an earlier grant, of this key or another, stays
        // dead: one that expired was never revoked.
        if (session.expiresAt != 0) ++session.nonce;
        // What the last key spent comes back at the rate it was granted.
        session.spentKrw = uint128(_decayed(session.spentKrw, session.maxDailyKrw, block.timestamp - session.windowStart));
        session.windowStart = uint64(block.timestamp);
        session.key = key;
        session.expiresAt = expiresAt;
        session.maxPerTxKrw = maxPerTxKrw;
        session.maxDailyKrw = maxDailyKrw;
        emit SessionGranted(key, expiresAt, maxPerTxKrw, maxDailyKrw);
    }

    /// @notice The kill switch. Revoking only tightens the account, so no step-up.
    function revokeSession() external onlySelf {
        Session storage session = _storage().session;
        emit SessionRevoked(session.key);
        session.key = address(0);
        ++session.nonce;
    }

    // --- core --------------------------------------------------------------

    function _run(
        Call[] memory calls,
        address[] memory assets,
        uint256 maxOutflowKrw,
        bool steppedUp,
        bool viaSession,
        bytes32 opHash
    ) private returns (uint256 outflowKrw) {
        if (calls.length == 0 || calls.length > MAX_CALLS) revert TooManyCalls(calls.length);

        address[] memory observed = _collectAssets(calls, assets);
        _preflight(calls, steppedUp);

        uint256[] memory before = _snapshot(observed);
        _dispatch(calls);

        outflowKrw = _measureOutflow(observed, before);
        if (outflowKrw > maxOutflowKrw) revert OutflowExceedsDeclared(outflowKrw, maxOutflowKrw);

        _assertNoDanglingApprovals(observed, calls);
        uint8 tier = _chargeLimits(outflowKrw, steppedUp, viaSession);

        emit BatchExecuted(opHash, outflowKrw, _storage().spentKrw, tier, steppedUp);
    }

    /// @dev A present-but-wrong co-signature reverts rather than silently
    ///      counting as "no step-up": the caller clearly meant to supply one.
    function _verifyStepUp(bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (sig.length == 0) return false;
        address signer = POLICY.stepUpSigner();
        if (signer == address(0)) revert BadStepUpSignature();
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hashStepUp(digest), sig);
        if (err != ECDSA.RecoverError.NoError || recovered != signer) revert BadStepUpSignature();
        return true;
    }

    /// @dev Everything checkable before execution: reject blacklisted
    ///      counterparties and non-allowlisted targets up front so the batch
    ///      never runs at all, rather than running and reverting.
    function _preflight(Call[] memory calls, bool steppedUp) private view {
        DelegateStorage storage $ = _storage();
        bool verifiedMode = !$.verifiedTransferDisabled;

        for (uint256 i; i < calls.length; ++i) {
            address to = calls[i].to;
            bytes memory data = calls[i].data;
            if (POLICY.blacklisted(to)) revert RecipientBlacklisted(to);

            if (data.length == 0) {
                // Bare value transfer: `to` is the counterparty, not a contract.
                if (verifiedMode && !_isTrustedRecipient($, to)) revert RecipientNotVerified(to);
                continue;
            }

            if (to == address(this)) {
                _checkSelfCall(data, steppedUp);
                continue;
            }
            if (!POLICY.allowedTarget(to)) {
                // A launchpad token is not allowlisted, and there are too many to
                // list. Its only use from a batch is granting an allowance to a
                // spender the registry already trusts, which is how a sale reaches
                // the launch router. It carries no value, and every asset the
                // policy protects stays on the router's observed list.
                if (calls[i].value != 0 || !_isApprovalToAllowedSpender(data)) revert TargetNotAllowed(to);
                continue;
            }
            // Listed per function. An allowance can be granted, and funds moved,
            // by more functions than the checks after the batch know to look for.
            if (data.length < 4 || !POLICY.allowedCall(to, bytes4(data))) revert CallNotAllowed(to, bytes4(data));

            address recipient = _recipientOf(to, data);
            if (recipient != address(0)) {
                if (POLICY.blacklisted(recipient)) revert RecipientBlacklisted(recipient);
                if (verifiedMode && !_isTrustedRecipient($, recipient)) revert RecipientNotVerified(recipient);
            }
        }
    }

    /// @dev A batch may reach the account's own settings, and nothing else of
    ///      itself: a nested `execute`/`executeSelf` would run a second policy
    ///      pass with a different step-up verdict.
    function _checkSelfCall(bytes memory data, bool steppedUp) private view {
        if (data.length < 4) revert SelfCallNotAllowed(bytes4(0));
        bytes4 selector = bytes4(data);

        if (selector == this.removeDepositAddress.selector || selector == this.revokeSession.selector) return;
        if (selector == this.grantSession.selector) {
            if (data.length < 132) revert SelfCallNotAllowed(selector);
            (,, uint256 stepUpKrw) = POLICY.tierLimits(POLICY.tierOf(address(this)));
            if (stepUpKrw != 0 && _word(data, 100) >= stepUpKrw && !steppedUp) revert StepUpRequiredFor(selector);
            return;
        }
        if (selector == this.registerDepositAddress.selector) {
            if (!steppedUp) revert StepUpRequiredFor(selector);
            return;
        }
        if (selector == this.setVerifiedTransferMode.selector) {
            // Turning the protection back on is always allowed.
            if (data.length >= 36 && _word(data, 4) == 0 && !steppedUp) revert StepUpRequiredFor(selector);
            return;
        }
        revert SelfCallNotAllowed(selector);
    }

    /// @dev Narrower than {_preflight}, which still runs. A launch token is on no
    ///      list, and {_preflight} lets one through only for an approval to an
    ///      allowed spender. Everything listed must also be on the session scope,
    ///      which keeps protected assets, plain sends and the account's own
    ///      settings out of a key's reach.
    function _checkSessionCalls(Call[] memory calls) private view {
        for (uint256 i; i < calls.length; ++i) {
            address to = calls[i].to;
            bytes memory data = calls[i].data;
            if (data.length < 4) revert SessionCallNotAllowed(to, bytes4(0));
            bytes4 selector = bytes4(data);
            if (to == address(this) || (POLICY.allowedTarget(to) && !SCOPE.allowedCall(to, selector))) {
                revert SessionCallNotAllowed(to, selector);
            }
        }
    }

    function _isTrustedRecipient(DelegateStorage storage $, address account) private view returns (bool) {
        return $.depositBook[account] != bytes32(0) || POLICY.verifiedRecipient(account);
    }

    /// @dev Pulls the counterparty out of the two ERC-20 calls that hand tokens
    ///      to a third party. Returns zero for anything else — the outflow
    ///      measurement, not this decoder, is what bounds those. Either call must
    ///      be exactly its arguments long: a token that pads short calldata would
    ///      otherwise send to a recipient this never read.
    function _recipientOf(address to, bytes memory data) private pure returns (address) {
        bytes4 selector = bytes4(data);
        address recipient;
        if (selector == IERC20.transfer.selector) {
            if (data.length != 68) revert MalformedCall(to, selector);
            recipient = address(uint160(_word(data, 4)));
        } else if (selector == IERC20.transferFrom.selector) {
            if (data.length != 100) revert MalformedCall(to, selector);
            recipient = address(uint160(_word(data, 36)));
        } else {
            return address(0);
        }
        // Zero means "no recipient" to the callers, so a transfer to it would skip their checks.
        if (recipient == address(0)) revert MalformedCall(to, selector);
        return recipient;
    }

    function _isApprovalToAllowedSpender(bytes memory data) private view returns (bool) {
        if (data.length != 68 || bytes4(data) != IERC20.approve.selector) return false;
        return POLICY.allowedSpender(address(uint160(_word(data, 4))));
    }

    /// @dev The 32-byte word at `offset` into `data`. Callers bound `offset + 32 <= data.length`.
    function _word(bytes memory data, uint256 offset) private pure returns (uint256 w) {
        assembly {
            w := mload(add(add(data, 0x20), offset))
        }
    }

    /// @dev Observed set = native ETH + whatever each target declares it can
    ///      move + whatever the caller explicitly declared. Because a target can
    ///      only be called if it is allowlisted, and every allowlisted target
    ///      enumerates its assets, there is no asset a batch can touch that is
    ///      not in this set.
    function _collectAssets(Call[] memory calls, address[] memory extra) private view returns (address[] memory) {
        uint256 max = POLICY.MAX_OBSERVED_ASSETS();
        address[] memory buf = new address[](max);
        uint256 n;

        buf[n++] = NATIVE;

        for (uint256 i; i < extra.length; ++i) {
            (buf, n) = _push(buf, n, max, extra[i]);
        }
        for (uint256 i; i < calls.length; ++i) {
            address[] memory declared = POLICY.targetAssets(calls[i].to);
            for (uint256 j; j < declared.length; ++j) {
                (buf, n) = _push(buf, n, max, declared[j]);
            }
        }

        address[] memory out = new address[](n);
        for (uint256 i; i < n; ++i) {
            out[i] = buf[i];
        }
        return out;
    }

    function _push(address[] memory buf, uint256 n, uint256 max, address asset)
        private
        pure
        returns (address[] memory, uint256)
    {
        for (uint256 i; i < n; ++i) {
            if (buf[i] == asset) return (buf, n);
        }
        if (n == max) revert TooManyAssets(n + 1);
        buf[n] = asset;
        return (buf, n + 1);
    }

    function _snapshot(address[] memory assets) private view returns (uint256[] memory) {
        uint256[] memory balances = new uint256[](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            balances[i] = _balanceOf(assets[i]);
        }
        return balances;
    }

    function _balanceOf(address asset) private view returns (uint256) {
        if (asset == NATIVE) return address(this).balance;
        return IERC20(asset).balanceOf(address(this));
    }

    function _dispatch(Call[] memory calls) private {
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }
    }

    /// @dev Only net *decreases* count. A swap that spends KRW and receives ETH
    ///      is charged for the KRW leg but credited nothing for the ETH leg,
    ///      which is deliberate: netting the two would let a round-trip through
    ///      a manipulated pool wash an unlimited amount through the limit.
    function _measureOutflow(address[] memory assets, uint256[] memory before) private view returns (uint256 krw) {
        for (uint256 i; i < assets.length; ++i) {
            uint256 balanceAfter = _balanceOf(assets[i]);
            if (balanceAfter >= before[i]) continue;
            krw += POLICY.valueInKrw(assets[i], before[i] - balanceAfter);
        }
    }

    /// @dev An `approve` that outlives the batch is an unmeasured outflow. This
    ///      is the escape hatch that a purely balance-based monitor misses. A
    ///      spender can be a contract the batch called or one it only named in an
    ///      `approve`, and an allowance cannot be enumerated, so both are read.
    function _assertNoDanglingApprovals(address[] memory assets, Call[] memory calls) private view {
        for (uint256 i; i < assets.length; ++i) {
            if (assets[i] == NATIVE) continue;
            for (uint256 j; j < calls.length; ++j) {
                _assertNoAllowance(assets[i], calls[j].to);
            }
        }
        for (uint256 j; j < calls.length; ++j) {
            bytes memory data = calls[j].data;
            if (data.length < 36 || bytes4(data) != IERC20.approve.selector) continue;
            _assertNoAllowance(calls[j].to, address(uint160(_word(data, 4))));
        }
    }

    function _assertNoAllowance(address asset, address spender) private view {
        if (spender == address(this) || POLICY.allowedSpender(spender)) return;
        uint256 remaining = IERC20(asset).allowance(address(this), spender);
        if (remaining != 0) revert DanglingApproval(asset, spender, remaining);
    }

    /// @dev Charges the daily limit and the step-up threshold; returns the tier applied.
    ///
    ///      Neither is a window that restarts at a fixed time: two full limits
    ///      could then leave either side of the restart. Each is a level that
    ///      drains evenly, its whole size per 24h, so the most that can leave at
    ///      once is one limit and the most in any 24h is two.
    ///
    ///      The step-up level counts what left since the last second factor, not
    ///      what one batch moves, so a batch cannot be split to stay under it.
    ///      Measured, not declared: a generous `maxOutflowKrw` alone never forces
    ///      a second factor, and an understated one cannot dodge it.
    function _chargeLimits(uint256 outflowKrw, bool steppedUp, bool viaSession) private returns (uint8 tier) {
        tier = POLICY.tierOf(address(this));
        (uint256 dailyKrw, uint256 perTxKrw, uint256 stepUpKrw) = POLICY.tierLimits(tier);
        if (dailyKrw == 0) revert TierNotConfigured(tier);
        if (outflowKrw > perTxKrw) revert PerTxLimitExceeded(outflowKrw, perTxKrw);

        DelegateStorage storage $ = _storage();
        uint256 elapsed = block.timestamp - $.windowStart;

        uint256 spent = _decayed($.spentKrw, dailyKrw, elapsed);
        uint256 remaining = dailyKrw > spent ? dailyKrw - spent : 0;
        if (outflowKrw > remaining) revert DailyLimitExceeded(outflowKrw, remaining);

        uint256 unstepped = steppedUp ? 0 : _decayed($.unsteppedKrw, stepUpKrw, elapsed) + outflowKrw;
        if (stepUpKrw != 0 && !steppedUp && (viaSession ? outflowKrw : unstepped) >= stepUpKrw) {
            revert StepUpRequired(viaSession ? outflowKrw : unstepped, stepUpKrw);
        }

        $.spentKrw = spent + outflowKrw;
        $.unsteppedKrw = unstepped;
        $.windowStart = uint64(block.timestamp);
    }

    /// @dev On top of {_chargeLimits}. `outflowKrw` already passed the key's
    ///      per-batch ceiling, which fits 128 bits.
    function _chargeSession(Session storage session, uint256 outflowKrw) private {
        uint256 spent = _decayed(session.spentKrw, session.maxDailyKrw, block.timestamp - session.windowStart);
        uint256 remaining = session.maxDailyKrw > spent ? session.maxDailyKrw - spent : 0;
        if (outflowKrw > remaining) revert SessionDailyLimitExceeded(outflowKrw, remaining);
        session.spentKrw = uint128(spent + outflowKrw);
        session.windowStart = uint64(block.timestamp);
    }

    /// @dev What is left of `used` after `elapsed` seconds of draining at `limit`
    ///      per {WINDOW}. Rounds toward more used.
    function _decayed(uint256 used, uint256 limit, uint256 elapsed) private pure returns (uint256) {
        if (elapsed >= WINDOW) return 0;
        uint256 drained = limit * elapsed / WINDOW;
        return used > drained ? used - drained : 0;
    }

    // --- EIP-712 -----------------------------------------------------------

    function _hashCalls(Call[] memory calls) private pure returns (bytes32) {
        bytes32[] memory callHashes = new bytes32[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            callHashes[i] = keccak256(abi.encode(_CALL_TYPEHASH, calls[i].to, calls[i].value, keccak256(calls[i].data)));
        }
        return keccak256(abi.encodePacked(callHashes));
    }

    /// @notice Digest the wallet must sign for {execute}. Exposed so the SDK
    ///         never has to re-derive the domain separator off-chain.
    function hashBatch(
        Call[] memory calls,
        address[] memory assets,
        uint256 maxOutflowKrw,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    _BATCH_TYPEHASH,
                    _hashCalls(calls),
                    keccak256(abi.encodePacked(assets)),
                    maxOutflowKrw,
                    nonce,
                    deadline
                )
            )
        );
    }

    /// @notice Digest a session key signs for {executeSession}.
    function hashSessionBatch(address key, Call[] memory calls, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(_SESSION_BATCH_TYPEHASH, key, _hashCalls(calls), nonce, deadline)));
    }

    /// @notice Digest the step-up key signs to approve the batch `digest` for
    ///         this account.
    function hashStepUp(bytes32 digest) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(_STEP_UP_TYPEHASH, digest)));
    }

    // --- views -------------------------------------------------------------

    function nonce() external view returns (uint256) {
        return _storage().nonce;
    }

    function verifiedTransferMode() external view returns (bool) {
        return !_storage().verifiedTransferDisabled;
    }

    /// @return label Non-zero when `account` is in this account's deposit book.
    function depositAddressLabel(address account) external view returns (bytes32 label) {
        return _storage().depositBook[account];
    }

    /// @notice What can leave right now under the daily limit, in KRW (18dp).
    function remainingDailyKrw() external view returns (uint256) {
        DelegateStorage storage $ = _storage();
        (uint256 dailyKrw,,) = POLICY.tierLimits(POLICY.tierOf(address(this)));
        uint256 spent = _decayed($.spentKrw, dailyKrw, block.timestamp - $.windowStart);
        return dailyKrw > spent ? dailyKrw - spent : 0;
    }

    /// @notice When the whole daily limit is available again.
    function windowResetsAt() external view returns (uint64) {
        DelegateStorage storage $ = _storage();
        (uint256 dailyKrw,,) = POLICY.tierLimits(POLICY.tierOf(address(this)));
        if (dailyKrw == 0 || $.spentKrw >= dailyKrw) return $.windowStart + WINDOW;
        return $.windowStart + uint64(Math.mulDiv($.spentKrw, WINDOW, dailyKrw, Math.Rounding.Ceil));
    }

    /// @notice What a batch can still move without a second factor, in KRW
    ///         (18dp). A batch whose outflow reaches this needs step-up.
    /// @return headroomKrw `type(uint256).max` when the tier has no step-up.
    function stepUpHeadroomKrw() external view returns (uint256 headroomKrw) {
        DelegateStorage storage $ = _storage();
        (,, uint256 stepUpKrw) = POLICY.tierLimits(POLICY.tierOf(address(this)));
        if (stepUpKrw == 0) return type(uint256).max;
        uint256 unstepped = _decayed($.unsteppedKrw, stepUpKrw, block.timestamp - $.windowStart);
        return stepUpKrw > unstepped ? stepUpKrw - unstepped : 0;
    }

    function currentSession() external view returns (Session memory) {
        return _storage().session;
    }

    /// @notice What the session key can still spend, in KRW (18dp). Zero when
    ///         there is no live key.
    function remainingSessionKrw() external view returns (uint256) {
        Session storage s = _storage().session;
        if (s.key == address(0) || block.timestamp > s.expiresAt) return 0;
        uint256 spent = _decayed(s.spentKrw, s.maxDailyKrw, block.timestamp - s.windowStart);
        return s.maxDailyKrw > spent ? s.maxDailyKrw - spent : 0;
    }

    function _storage() private pure returns (DelegateStorage storage $) {
        bytes32 slot = _STORAGE_SLOT;
        assembly {
            $.slot := slot
        }
    }
}
