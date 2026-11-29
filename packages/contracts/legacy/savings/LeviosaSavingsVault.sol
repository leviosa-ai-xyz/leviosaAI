// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title LeviosaSavingsVault
/// @notice KRW savings (예치) for Leviosa accounts: an ERC-4626 vault whose
///         yield is streamed linearly from a reserve the operator funds. On
///         testnet that reserve is minted KRW; the accounting is the real thing.
///
/// @dev Two deviations from a plain ERC-4626, both so the vault cannot become a
///      side door around {LeviosaDelegate}'s outflow measurement:
///        - Shares are non-transferable. Otherwise a batch could move value out
///          as shares, an asset the delegate does not observe.
///        - `withdraw`/`redeem` pay only the share owner. Otherwise a batch could
///          send KRW from the vault straight to a third party without it ever
///          leaving the account's own balance.
///
///      Yield streams only while someone holds shares. Streaming into an empty
///      vault would pile unowned assets behind a zero supply, and the next
///      depositor's shares would then be priced against that pile and round
///      down to a handful of wei — a loss on deposit that grows with idle time.
///      The 10^6 virtual-share offset bounds what rounding is left.
contract LeviosaSavingsVault is ERC4626, Ownable {
    using SafeERC20 for IERC20;

    /// @notice KRW held for future yield; not yet part of `totalAssets`.
    uint256 public rewardReserve;
    /// @notice KRW (18dp) streamed into `totalAssets` per second.
    uint256 public rewardRatePerSecond;
    uint64 public lastDrip;

    error SharesNonTransferable();
    error ReceiverMustBeOwner(address receiver, address owner);

    event RewardsFunded(address indexed from, uint256 amount);
    event RewardRateUpdated(uint256 ratePerSecond);

    constructor(IERC20 krw, address owner_)
        ERC20("Leviosa KRW Savings", "lvKRW")
        ERC4626(krw)
        Ownable(owner_)
    {
        lastDrip = uint64(block.timestamp);
    }

    // --- yield -------------------------------------------------------------

    function fundRewards(uint256 amount) external {
        _drip();
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), amount);
        rewardReserve += amount;
        emit RewardsFunded(msg.sender, amount);
    }

    function setRewardRate(uint256 ratePerSecond) external onlyOwner {
        _drip();
        rewardRatePerSecond = ratePerSecond;
        emit RewardRateUpdated(ratePerSecond);
    }

    /// @dev Share price only moves through `totalAssets`, which already counts
    ///      the pending stream — so realising it changes no one's balance. Run
    ///      before every supply change, so the stream is always credited to the
    ///      holders who were there while it accrued.
    function _drip() private {
        rewardReserve -= _pendingReward();
        lastDrip = uint64(block.timestamp);
    }

    function _pendingReward() private view returns (uint256) {
        if (totalSupply() == 0) return 0;
        uint256 streamed = (block.timestamp - lastDrip) * rewardRatePerSecond;
        return streamed < rewardReserve ? streamed : rewardReserve;
    }

    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        // With an empty vault this only restarts the clock, so idle time is never paid out.
        _drip();
        super._deposit(caller, receiver, assets, shares);
    }

    /// @inheritdoc ERC4626
    function totalAssets() public view override returns (uint256) {
        return IERC20(asset()).balanceOf(address(this)) - rewardReserve + _pendingReward();
    }

    // --- policy-safety overrides -------------------------------------------

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) revert SharesNonTransferable();
        super._update(from, to, value);
    }

    function _withdraw(address caller, address receiver, address owner, uint256 assets, uint256 shares)
        internal
        override
    {
        if (receiver != owner) revert ReceiverMustBeOwner(receiver, owner);
        _drip();
        super._withdraw(caller, receiver, owner, assets, shares);
    }
}
