// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Owned} from "./Owned.sol";

/// @notice Values any supported asset in KRW. Stands in for the Upbit oracle.
/// @dev Every quote is returned with 18 decimals of KRW precision, i.e. the
///      same base unit as {MockKRW}. So valuing 1 KRW returns 1e18, and the
///      policy limits below can be written in plain `1_000_000e18` = 1,000,000원.
contract KrwOracle is Owned {
    struct Feed {
        /// @dev KRW (18dp) for one whole unit of the asset.
        uint256 krwPerUnit;
        /// @dev Decimals of the asset itself, used to scale raw amounts.
        uint8 assetDecimals;
        uint64 updatedAt;
    }

    /// @dev Past this, `10 ** assetDecimals` no longer leaves room for an amount.
    uint8 public constant MAX_DECIMALS = 36;

    /// @dev Keyed by asset address. Native ETH, which has no ERC-20 address, is
    ///      keyed by `address(0)`, the sentinel {LeviosaDelegate} uses for it.
    mapping(address => Feed) public feeds;

    /// @notice Quotes older than this are treated as unusable.
    uint64 public maxStaleness = 7 days;

    error NoFeed(address asset);
    error StaleFeed(address asset, uint64 updatedAt);
    error ZeroPrice(address asset);
    error DecimalsTooLarge(address asset, uint8 assetDecimals);
    error LengthMismatch();

    event FeedUpdated(address indexed asset, uint256 krwPerUnit, uint8 assetDecimals);
    event MaxStalenessUpdated(uint64 maxStaleness);

    constructor(address owner_) Owned(owner_) {}

    /// @dev A price of zero would value every outflow at nothing and so switch
    ///      the limits off for that asset, so it is not a price.
    function setFeed(address asset, uint256 krwPerUnit, uint8 assetDecimals) public onlyOwner {
        if (krwPerUnit == 0) revert ZeroPrice(asset);
        if (assetDecimals > MAX_DECIMALS) revert DecimalsTooLarge(asset, assetDecimals);
        feeds[asset] = Feed({krwPerUnit: krwPerUnit, assetDecimals: assetDecimals, updatedAt: uint64(block.timestamp)});
        emit FeedUpdated(asset, krwPerUnit, assetDecimals);
    }

    function setFeeds(address[] calldata assets, uint256[] calldata krwPerUnit, uint8[] calldata assetDecimals)
        external
        onlyOwner
    {
        if (assets.length != krwPerUnit.length || assets.length != assetDecimals.length) {
            revert LengthMismatch();
        }
        for (uint256 i; i < assets.length; ++i) {
            setFeed(assets[i], krwPerUnit[i], assetDecimals[i]);
        }
    }

    function setMaxStaleness(uint64 seconds_) external onlyOwner {
        maxStaleness = seconds_;
        emit MaxStalenessUpdated(seconds_);
    }

    /// @notice Converts a raw asset amount into KRW (18dp), rounded up so that
    ///         an outflow too small to price still counts against a limit.
    function valueInKrw(address asset, uint256 amount) external view returns (uint256) {
        Feed memory f = feeds[asset];
        if (f.updatedAt == 0) revert NoFeed(asset);
        if (block.timestamp > f.updatedAt + maxStaleness) revert StaleFeed(asset, f.updatedAt);
        return Math.mulDiv(amount, f.krwPerUnit, 10 ** f.assetDecimals, Math.Rounding.Ceil);
    }
}
