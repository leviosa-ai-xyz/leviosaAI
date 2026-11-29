// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {KrwOracle} from "./KrwOracle.sol";
import {Owned} from "./Owned.sol";

/// @notice Owns {KrwOracle} so that a server can keep its price live without
///         holding the power to set any price it likes.
/// @dev Spending limits are priced by the oracle, so whoever moves the price moves
///      every limit. The keeper key sits on a server, so one push can move a price
///      by `maxMoveBps` at most, and pushes are spaced out. Small steps compound,
///      so every push must also stay within `maxDriftBps` of the last price the
///      owner set: a stolen key can pull a price that far and no further, and the
///      owner ends it with {reclaimOracle}.
contract BoundedPriceKeeper is Owned {
    uint16 public constant BPS = 10_000;
    /// @notice The widest single step the owner may configure.
    uint16 public constant MAX_MOVE_BPS = 1_000;
    /// @notice The widest drift from the anchor the owner may configure.
    uint16 public constant MAX_DRIFT_BPS = 5_000;

    KrwOracle public immutable ORACLE;

    address public keeper;
    uint16 public maxMoveBps;
    uint16 public maxDriftBps;
    uint32 public minInterval;
    mapping(address asset => uint64 at) public lastPush;
    /// @notice The price the owner last set for an asset, or the one the keeper
    ///         first found there. Pushes are held near it.
    mapping(address asset => uint256 krwPerUnit) public anchor;

    event KeeperUpdated(address indexed keeper);
    event BoundsUpdated(uint16 maxMoveBps, uint16 maxDriftBps, uint32 minInterval);

    error NotKeeper(address caller);
    error NoFeed(address asset);
    error TooSoon(address asset, uint64 nextAt);
    error MoveTooLarge(uint256 current, uint256 proposed);
    error DriftTooLarge(uint256 anchor, uint256 proposed);
    error InvalidBounds();

    constructor(
        address owner_,
        KrwOracle oracle,
        address keeper_,
        uint16 maxMoveBps_,
        uint16 maxDriftBps_,
        uint32 minInterval_
    ) Owned(owner_) {
        ORACLE = oracle;
        keeper = keeper_;
        emit KeeperUpdated(keeper_);
        _setBounds(maxMoveBps_, maxDriftBps_, minInterval_);
    }

    /// @notice Moves a feed that already exists, within the bounds.
    function push(address asset, uint256 krwPerUnit) external {
        if (msg.sender != keeper) revert NotKeeper(msg.sender);
        (uint256 current, uint8 decimals, uint64 updatedAt) = ORACLE.feeds(asset);
        if (updatedAt == 0) revert NoFeed(asset);

        uint64 nextAt = lastPush[asset] + minInterval;
        if (block.timestamp < nextAt) revert TooSoon(asset, nextAt);

        if (_distance(krwPerUnit, current) * BPS > current * maxMoveBps) revert MoveTooLarge(current, krwPerUnit);
        uint256 pinned = anchor[asset];
        if (pinned == 0) pinned = anchor[asset] = current;
        if (_distance(krwPerUnit, pinned) * BPS > pinned * maxDriftBps) {
            revert DriftTooLarge(pinned, krwPerUnit);
        }

        lastPush[asset] = uint64(block.timestamp);
        ORACLE.setFeed(asset, krwPerUnit, decimals);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperUpdated(keeper_);
    }

    function setBounds(uint16 maxMoveBps_, uint16 maxDriftBps_, uint32 minInterval_) external onlyOwner {
        _setBounds(maxMoveBps_, maxDriftBps_, minInterval_);
    }

    /// @notice Sets a feed without bounds, for a price far from the last one, and
    ///         makes it the anchor the keeper's pushes are held near.
    function setFeed(address asset, uint256 krwPerUnit, uint8 assetDecimals) external onlyOwner {
        anchor[asset] = krwPerUnit;
        ORACLE.setFeed(asset, krwPerUnit, assetDecimals);
    }

    /// @notice Takes the oracle once its owner has offered it to this contract.
    function acceptOracle() external onlyOwner {
        ORACLE.acceptOwnership();
    }

    /// @notice Offers the oracle back, ending this contract's role once `to` accepts.
    function reclaimOracle(address to) external onlyOwner {
        ORACLE.transferOwnership(to);
    }

    /// @dev A zero interval or a step of 100% would leave the keeper unbounded.
    function _setBounds(uint16 maxMoveBps_, uint16 maxDriftBps_, uint32 minInterval_) private {
        if (
            maxMoveBps_ == 0 || maxMoveBps_ > MAX_MOVE_BPS || maxDriftBps_ < maxMoveBps_ || maxDriftBps_ > MAX_DRIFT_BPS
                || minInterval_ == 0
        ) revert InvalidBounds();
        maxMoveBps = maxMoveBps_;
        maxDriftBps = maxDriftBps_;
        minInterval = minInterval_;
        emit BoundsUpdated(maxMoveBps_, maxDriftBps_, minInterval_);
    }

    function _distance(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a - b : b - a;
    }
}
