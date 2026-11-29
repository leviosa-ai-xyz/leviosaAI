// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IAttestation} from "./IAttestation.sol";

/// @notice The read surface of GIWA's DojangScroll (v0.5.x) this adapter uses.
interface IDojangScroll {
    function isVerified(address addr, bytes32 attesterId) external view returns (bool);
}

/// @title DojangTierAdapter
/// @notice Tier source that honours GIWA's real Dojang: an address that Upbit
///         Korea has verified on-chain (an EAS attestation read through
///         DojangScroll) gets at least {dojangTier}. Everything else falls back
///         to the local issuer ({MockDojang}), which the backend still uses for
///         the demo's KYC flow.
contract DojangTierAdapter is IAttestation, Ownable {
    /// @dev keccak256("dojang.dojangattesterids.upbitkorea"), per DojangAttesterIds.
    bytes32 public constant UPBIT_KOREA = keccak256("dojang.dojangattesterids.upbitkorea");

    IAttestation public local;
    IDojangScroll public scroll;
    uint8 public dojangTier;

    event SourcesUpdated(address indexed local, address indexed scroll, uint8 dojangTier);

    constructor(address owner_, IAttestation local_, IDojangScroll scroll_, uint8 dojangTier_) Ownable(owner_) {
        _set(local_, scroll_, dojangTier_);
    }

    function setSources(IAttestation local_, IDojangScroll scroll_, uint8 dojangTier_) external onlyOwner {
        _set(local_, scroll_, dojangTier_);
    }

    function _set(IAttestation local_, IDojangScroll scroll_, uint8 dojangTier_) private {
        local = local_;
        scroll = scroll_;
        dojangTier = dojangTier_;
        emit SourcesUpdated(address(local_), address(scroll_), dojangTier_);
    }

    /// @inheritdoc IAttestation
    function tierOf(address account) external view returns (uint8 tier) {
        tier = local.tierOf(account);
        if (tier < dojangTier && isDojangVerified(account)) tier = dojangTier;
    }

    /// @notice Whether Upbit Korea has verified `account` in GIWA Dojang. A
    ///         missing or reverting scroll reads as "not verified" so an outage
    ///         there can only lower a tier, never block the account.
    function isDojangVerified(address account) public view returns (bool) {
        address s = address(scroll);
        // `try` does not catch a call to an address without code (the return
        // data fails to decode in the caller), so check first.
        if (s.code.length == 0) return false;
        try IDojangScroll(s).isVerified(account, UPBIT_KOREA) returns (bool verified) {
            return verified;
        } catch {
            return false;
        }
    }
}
