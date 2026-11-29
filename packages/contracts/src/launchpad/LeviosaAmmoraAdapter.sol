// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IAmmoraFactory {
    function tokenForCurve(address curve) external view returns (address);
}

interface IAmmoraCurve {
    struct SwapResult {
        uint256 amountIn;
        uint256 amountOut;
        uint256 amountLeft;
        uint256 nextSqrtPrice;
    }

    function quoteToken() external view returns (address);

    /// @param includedAmountIn What is spent, the curve's fee inside it.
    /// @param baseForQuote True to sell the launch token, false to buy it.
    function swapExactInput(
        uint256 includedAmountIn,
        uint256 minimumAmountOut,
        bool baseForQuote,
        bool allowPartialFill,
        address recipient,
        uint256 deadline
    ) external returns (SwapResult memory);
}

interface IWrappedNative {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @notice Trades ETH against a token on its Ammora bonding curve, as one call
///         with the recipient named first.
/// @dev An Ammora curve is priced in WETH and pulls it from its caller. Ammora's
///      native router would wrap for the wallet, but its execution registry
///      admits none of the curves this factory launches, and its aggregation
///      router nests the recipient where {LeviosaLaunchRouter} cannot check it.
///      Holds nothing between calls and has no owner. A token that has migrated
///      trades on its pool, through Ammora's native router, not here.
contract LeviosaAmmoraAdapter {
    using SafeERC20 for IERC20;

    IAmmoraFactory public immutable FACTORY;
    address public immutable WETH;

    error ZeroAddress();
    error ZeroAmount();
    error NotACurve(address curve);
    error NotPricedInEth(address curve);
    error UnexpectedEth();
    error EthTransferFailed();

    constructor(address factory, address weth) {
        if (factory == address(0) || weth == address(0)) revert ZeroAddress();
        FACTORY = IAmmoraFactory(factory);
        WETH = weth;
    }

    /// @dev WETH unwraps here when a curve leaves part of a buy unspent.
    receive() external payable {
        if (msg.sender != WETH) revert UnexpectedEth();
    }

    /// @notice Spends `msg.value` on the curve's token, sent to `recipient`.
    /// @dev A buy larger than what the curve has left fills what it can: the
    ///      rest goes back to the caller as ETH.
    function buy(address recipient, uint256 minTokensOut, address curve)
        external
        payable
        returns (uint256 tokensOut)
    {
        if (msg.value == 0) revert ZeroAmount();
        _check(recipient, curve);

        IWrappedNative(WETH).deposit{value: msg.value}();
        IERC20(WETH).forceApprove(curve, msg.value);
        IAmmoraCurve.SwapResult memory fill =
            IAmmoraCurve(curve).swapExactInput(msg.value, minTokensOut, false, true, recipient, block.timestamp);
        tokensOut = fill.amountOut;
        uint256 unspent = fill.amountLeft;
        IERC20(WETH).forceApprove(curve, 0);

        // Counted from this order, never the balance, which is not this caller's alone.
        if (unspent != 0) {
            IWrappedNative(WETH).withdraw(unspent);
            (bool ok,) = msg.sender.call{value: unspent}("");
            if (!ok) revert EthTransferFailed();
        }
    }

    /// @notice Sells `amount` of the curve's token from the caller's allowance.
    /// @dev Pays `recipient` in WETH, which is what the curve holds.
    function sell(address recipient, uint256 amount, uint256 minEthOut, address curve)
        external
        returns (uint256 ethOut)
    {
        if (amount == 0) revert ZeroAmount();
        IERC20 token = IERC20(_check(recipient, curve));

        token.safeTransferFrom(msg.sender, address(this), amount);
        token.forceApprove(curve, amount);
        ethOut =
            IAmmoraCurve(curve).swapExactInput(amount, minEthOut, true, false, recipient, block.timestamp).amountOut;
        token.forceApprove(curve, 0);
    }

    /// @dev Only curves the factory launched: the adapter approves its target.
    function _check(address recipient, address curve) private view returns (address token) {
        if (recipient == address(0)) revert ZeroAddress();
        token = FACTORY.tokenForCurve(curve);
        if (token == address(0)) revert NotACurve(curve);
        if (IAmmoraCurve(curve).quoteToken() != WETH) revert NotPricedInEth(curve);
    }
}
