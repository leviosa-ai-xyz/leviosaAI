// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {KrwOracle} from "./KrwOracle.sol";
import {Owned} from "./Owned.sol";

/// @notice The shared, off-EOA half of the policy layer: who is trusted, which
///         contracts may be called, each account's tier, and how much each tier
///         may move.
/// @dev {LeviosaDelegate} runs inside each user's EOA and reads everything
///      global from here, so a policy change lands for every user at once and no
///      per-EOA migration is needed.
contract PolicyRegistry is Owned {
    /// @dev Bound on how many assets one batch may be checked against, so the
    ///      effect-check loop can never be pushed past the block gas limit.
    uint256 public constant MAX_OBSERVED_ASSETS = 8;

    struct TierLimits {
        /// @dev Ceiling on net outflow in KRW (18dp): the most at once, refilled
        ///      evenly over 24h. 0 disables the tier.
        uint256 dailyKrw;
        /// @dev Ceiling on a single batch, in KRW (18dp).
        uint256 perTxKrw;
        /// @dev Once the net outflow since the last second factor reaches this, a
        ///      batch also needs a co-signature from {stepUpSigner} — the backend
        ///      key that only signs after the user passes a second factor.
        ///      Enforced by {LeviosaDelegate}. 0 disables step-up for the tier.
        uint256 stepUpKrw;
    }

    KrwOracle public oracle;
    /// @notice Key that co-signs step-up (2FA) approvals. Zero means no batch
    ///         that needs step-up can execute — the check fails closed.
    address public stepUpSigner;

    mapping(uint8 => TierLimits) public tierLimits;
    /// @notice Each account's tier, set once the account passes KYC. An account
    ///         never set is tier 0.
    mapping(address => uint8) public tierOf;
    /// @notice Key that may set tiers besides the owner, so the server that runs
    ///         KYC holds this role and nothing else on the registry.
    address public tierWriter;

    /// @notice Contracts a batch is allowed to call.
    mapping(address => bool) public allowedTarget;
    /// @notice The functions a batch may call on an allowed target. A target with
    ///         none listed cannot be called at all, so a function that moves
    ///         funds or grants an allowance under another name is out of reach
    ///         until someone has read it and listed it.
    mapping(address target => mapping(bytes4 selector => bool allowed)) public allowedCall;
    /// @notice Assets each allowed target is permitted to move. Used to derive
    ///         the observed-asset set so a batch cannot drain a token it never
    ///         declared. See {LeviosaDelegate._collectAssets}.
    mapping(address => address[]) private _targetAssets;
    /// @notice Spenders that may hold a non-zero ERC-20 allowance after a batch,
    ///         and that a batch may approve on a token no one listed. Such an
    ///         outflow is not measured, so this list is only for contracts that
    ///         pay the wallet itself: never a DEX manager with a free recipient,
    ///         whose swaps approve the exact amount and need no entry here.
    mapping(address => bool) public allowedSpender;
    /// @notice Recipients accepted while Verified Transfer mode is on.
    mapping(address => bool) public verifiedRecipient;
    /// @notice Always rejected, regardless of mode or tier.
    mapping(address => bool) public blacklisted;

    event OracleUpdated(address indexed oracle);
    event StepUpSignerUpdated(address indexed signer);
    event TierLimitsUpdated(uint8 indexed tier, uint256 dailyKrw, uint256 perTxKrw, uint256 stepUpKrw);
    event TierSet(address indexed account, uint8 tier);
    event TierWriterUpdated(address indexed writer);
    event CallAllowed(address indexed target, bytes4 indexed selector, bool allowed);
    event TargetAllowed(address indexed target, bool allowed);
    event TargetAssetsUpdated(address indexed target, address[] assets);
    event SpenderAllowed(address indexed spender, bool allowed);
    event RecipientVerified(address indexed recipient, bool verified);
    event Blacklisted(address indexed account, bool blocked);

    error TooManyAssets(uint256 count);
    error NotTierWriter(address caller);

    constructor(address owner_, KrwOracle oracle_) Owned(owner_) {
        oracle = oracle_;
        emit OracleUpdated(address(oracle_));
    }

    // --- configuration -----------------------------------------------------

    function setOracle(KrwOracle oracle_) external onlyOwner {
        oracle = oracle_;
        emit OracleUpdated(address(oracle_));
    }

    function setStepUpSigner(address signer) external onlyOwner {
        stepUpSigner = signer;
        emit StepUpSignerUpdated(signer);
    }

    function setTierLimits(uint8 tier, uint256 dailyKrw, uint256 perTxKrw, uint256 stepUpKrw) external onlyOwner {
        tierLimits[tier] = TierLimits({dailyKrw: dailyKrw, perTxKrw: perTxKrw, stepUpKrw: stepUpKrw});
        emit TierLimitsUpdated(tier, dailyKrw, perTxKrw, stepUpKrw);
    }

    function setTierWriter(address writer) external onlyOwner {
        tierWriter = writer;
        emit TierWriterUpdated(writer);
    }

    function setTier(address account, uint8 tier) external {
        if (msg.sender != tierWriter && msg.sender != owner()) revert NotTierWriter(msg.sender);
        tierOf[account] = tier;
        emit TierSet(account, tier);
    }

    function setTarget(address target, bool allowed, address[] calldata assets) external onlyOwner {
        if (assets.length > MAX_OBSERVED_ASSETS) revert TooManyAssets(assets.length);
        allowedTarget[target] = allowed;
        _targetAssets[target] = assets;
        emit TargetAllowed(target, allowed);
        emit TargetAssetsUpdated(target, assets);
    }

    function setCalls(address target, bytes4[] calldata selectors, bool allowed) external onlyOwner {
        for (uint256 i; i < selectors.length; ++i) {
            allowedCall[target][selectors[i]] = allowed;
            emit CallAllowed(target, selectors[i], allowed);
        }
    }

    function setSpender(address spender, bool allowed) external onlyOwner {
        allowedSpender[spender] = allowed;
        emit SpenderAllowed(spender, allowed);
    }

    function setVerifiedRecipient(address recipient, bool verified) public onlyOwner {
        verifiedRecipient[recipient] = verified;
        emit RecipientVerified(recipient, verified);
    }

    function setVerifiedRecipients(address[] calldata recipients, bool verified) external onlyOwner {
        for (uint256 i; i < recipients.length; ++i) {
            setVerifiedRecipient(recipients[i], verified);
        }
    }

    function setBlacklisted(address account, bool blocked) external onlyOwner {
        blacklisted[account] = blocked;
        emit Blacklisted(account, blocked);
    }

    // --- views -------------------------------------------------------------

    function targetAssets(address target) external view returns (address[] memory) {
        return _targetAssets[target];
    }

    function valueInKrw(address asset, uint256 amount) external view returns (uint256) {
        return oracle.valueInKrw(asset, amount);
    }
}
