// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal surface the policy layer needs from an on-chain KYC
///         attestation source. GIWA's "도장" is not public yet, so
///         {MockDojang} implements this and the real one can be swapped in by
///         pointing {PolicyRegistry} at a different address.
interface IAttestation {
    /// @return tier 0 = unverified, 1 = basic, 2 = identity-verified, 3 = enhanced.
    function tierOf(address account) external view returns (uint8 tier);
}
