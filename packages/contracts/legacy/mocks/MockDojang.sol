// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IAttestation} from "../policy/IAttestation.sol";

/// @notice Testnet stand-in for GIWA's 도장 (on-chain KYC attestation).
/// @dev Only a commitment to the identity payload is stored on-chain. The name,
///      phone number and birth date the user types in the demo never leave the
///      backend, which posts `keccak256(name, phone, birth, salt)` here.
contract MockDojang is IAttestation, Ownable {
    uint8 public constant TIER_NONE = 0;
    uint8 public constant TIER_BASIC = 1;
    uint8 public constant TIER_VERIFIED = 2;
    uint8 public constant TIER_ENHANCED = 3;

    struct Attestation {
        uint8 tier;
        uint64 issuedAt;
        uint64 expiresAt;
        bytes32 identityCommitment;
    }

    mapping(address => Attestation) private _attestations;
    /// @notice Backend keys allowed to issue attestations.
    mapping(address => bool) public issuers;

    error NotIssuer(address caller);
    error InvalidTier(uint8 tier);

    event Attested(address indexed account, uint8 tier, uint64 expiresAt, bytes32 identityCommitment);
    event Revoked(address indexed account);
    event IssuerSet(address indexed issuer, bool allowed);

    modifier onlyIssuer() {
        if (!issuers[msg.sender] && msg.sender != owner()) revert NotIssuer(msg.sender);
        _;
    }

    constructor(address owner_) Ownable(owner_) {
        issuers[owner_] = true;
        emit IssuerSet(owner_, true);
    }

    function setIssuer(address issuer, bool allowed) external onlyOwner {
        issuers[issuer] = allowed;
        emit IssuerSet(issuer, allowed);
    }

    /// @param validFor Seconds until the attestation lapses. 0 means no expiry.
    function attest(address account, uint8 tier, bytes32 identityCommitment, uint64 validFor) external onlyIssuer {
        if (tier > TIER_ENHANCED) revert InvalidTier(tier);
        uint64 expiresAt = validFor == 0 ? 0 : uint64(block.timestamp) + validFor;
        _attestations[account] =
            Attestation({tier: tier, issuedAt: uint64(block.timestamp), expiresAt: expiresAt, identityCommitment: identityCommitment});
        emit Attested(account, tier, expiresAt, identityCommitment);
    }

    function revoke(address account) external onlyIssuer {
        delete _attestations[account];
        emit Revoked(account);
    }

    /// @inheritdoc IAttestation
    function tierOf(address account) external view returns (uint8) {
        Attestation memory a = _attestations[account];
        if (a.expiresAt != 0 && block.timestamp > a.expiresAt) return TIER_NONE;
        return a.tier;
    }

    function attestationOf(address account) external view returns (Attestation memory) {
        return _attestations[account];
    }
}
