// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Owned} from "../policy/Owned.sol";

/// @title LeviosaFeeVault
/// @notice The router's treasury. It holds the platform fee and pays out the part
///         of it that belongs to referrers and to cashback tiers.
/// @dev Who earned what is worked out off-chain from the router's own events, and
///      the server signs each wallet's running total. A claim pays the difference
///      from what that wallet has taken, so an old signature pays nothing and a
///      relayer can submit one for a wallet that holds no gas. Anyone may submit,
///      since the money only ever goes to the wallet named in the signature.
///
///      The signer sits on a server, so it is bounded: what it can pay out at
///      once is capped here, the cap refills evenly over a day, and the owner can
///      replace it. The cap, and as much again per day, is what a stolen key is
///      worth until it is replaced.
///
/// @custom:security Reviewed with an AI model, not audited by a firm. Testnet only.
contract LeviosaFeeVault is Owned, EIP712, ReentrancyGuardTransient {
    using ECDSA for bytes32;

    bytes32 private constant _CLAIM_TYPEHASH = keccak256("Claim(address account,uint256 cumulative,uint256 deadline)");

    uint64 public constant WINDOW = 24 hours;

    /// @notice Key that signs running totals. Zero stops every claim.
    address public signer;
    /// @notice The most that claims can take out of here at once. What is paid
    ///         comes back evenly over {WINDOW}.
    uint256 public maxPayoutPerWindow;
    /// @notice When {paidInWindow} was last brought up to date.
    uint64 public windowStart;
    /// @notice What claims have used of the cap, as of {windowStart}.
    uint256 public paidInWindow;
    /// @notice What each wallet has taken so far.
    mapping(address account => uint256 total) public claimed;

    event Claimed(address indexed account, uint256 amount, uint256 cumulative);
    event SignerUpdated(address indexed signer);
    event MaxPayoutUpdated(uint256 maxPayoutPerWindow);
    event Swept(address indexed to, uint256 amount);

    error ClaimExpired(uint256 deadline);
    error BadClaimSignature();
    error NothingToClaim(uint256 cumulative, uint256 claimed);
    error PayoutCapExceeded(uint256 amount, uint256 remaining);
    error ZeroAddress();
    error EthTransferFailed(address to);

    constructor(address owner_, address signer_, uint256 maxPayoutPerWindow_)
        Owned(owner_)
        EIP712("LeviosaFeeVault", "1")
    {
        signer = signer_;
        maxPayoutPerWindow = maxPayoutPerWindow_;
        emit SignerUpdated(signer_);
        emit MaxPayoutUpdated(maxPayoutPerWindow_);
    }

    receive() external payable {}

    /// @notice Pays `account` what its signed running total adds to what it has taken.
    /// @return amount What was paid.
    function claim(address account, uint256 cumulative, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 amount)
    {
        if (block.timestamp > deadline) revert ClaimExpired(deadline);
        if (signer == address(0) || hashClaim(account, cumulative, deadline).recover(signature) != signer) {
            revert BadClaimSignature();
        }

        uint256 taken = claimed[account];
        if (cumulative <= taken) revert NothingToClaim(cumulative, taken);
        amount = cumulative - taken;

        uint256 paid = _settle();
        uint256 remaining = maxPayoutPerWindow > paid ? maxPayoutPerWindow - paid : 0;
        if (amount > remaining) revert PayoutCapExceeded(amount, remaining);

        paidInWindow = paid + amount;
        claimed[account] = cumulative;
        _send(account, amount);
        emit Claimed(account, amount, cumulative);
    }

    /// @notice Digest the signer signs for {claim}.
    function hashClaim(address account, uint256 cumulative, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(_CLAIM_TYPEHASH, account, cumulative, deadline)));
    }

    // --- owner -------------------------------------------------------------

    function setSigner(address signer_) external onlyOwner {
        signer = signer_;
        emit SignerUpdated(signer_);
    }

    function setMaxPayoutPerWindow(uint256 maxPayoutPerWindow_) external onlyOwner {
        // What was paid under the old cap comes back at the old rate.
        _settle();
        maxPayoutPerWindow = maxPayoutPerWindow_;
        emit MaxPayoutUpdated(maxPayoutPerWindow_);
    }

    /// @notice Takes the platform's share out.
    function sweep(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        _send(to, amount);
        emit Swept(to, amount);
    }

    /// @dev Brings the used part of the cap up to now. A window that restarted at
    ///      a fixed time would let two caps go out either side of the restart.
    function _settle() private returns (uint256 paid) {
        uint256 elapsed = block.timestamp - windowStart;
        uint256 refill = elapsed >= WINDOW ? maxPayoutPerWindow : maxPayoutPerWindow * elapsed / WINDOW;
        paid = paidInWindow > refill ? paidInWindow - refill : 0;
        paidInWindow = paid;
        windowStart = uint64(block.timestamp);
    }

    function _send(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed(to);
    }
}
