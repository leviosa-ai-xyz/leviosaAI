// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev A PancakeSwap Infinity pool. `parameters` packs the tick spacing above
///      the hook bitmap. Native ETH is the zero address, always `currency0`.
struct PoolKey {
    address currency0;
    address currency1;
    address hooks;
    address poolManager;
    uint24 fee;
    bytes32 parameters;
}

interface IInfinityVault {
    function lock(bytes calldata data) external returns (bytes memory);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface ICLPoolManager {
    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    /// @return delta amount0 in the high 128 bits, amount1 in the low. Negative is owed to the vault.
    function swap(PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        external
        returns (int256 delta);
}

interface IWrappedEth {
    function deposit() external payable;
}

/// @notice Trades ETH against a token on a PancakeSwap Infinity concentrated
///         liquidity pool, as one call with the recipient named first.
/// @dev Giwater's own entry point is the Universal Router, whose commands nest
///      the recipient and pull tokens through Permit2. {LeviosaLaunchRouter}
///      can check neither, so it forwards here instead. Holds nothing between
///      calls and has no owner: it spends only what its caller sends or
///      approves, and pays only the recipient its caller names.
contract LeviosaInfinityAdapter {
    using SafeERC20 for IERC20;

    IInfinityVault public immutable VAULT;
    address public immutable POOL_MANAGER;
    address public immutable WETH;

    /// @dev The pool's own price bounds, one step inside: a swap runs until the
    ///      input is spent. The floor on what comes out is the caller's.
    uint160 private constant MIN_SQRT_PRICE = 4295128739 + 1;
    uint160 private constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342 - 1;

    struct Swap {
        PoolKey key;
        bool buying;
        address payer;
        address recipient;
        uint256 amount;
    }

    error ZeroAddress();
    error ZeroAmount();
    error NotVault();
    error WrongPoolManager(address poolManager);
    error NotAnEthPool();
    error InsufficientOutput(uint256 received, uint256 minimum);
    error EthTransferFailed();

    constructor(address vault, address poolManager, address weth) {
        if (vault == address(0) || poolManager == address(0) || weth == address(0)) revert ZeroAddress();
        VAULT = IInfinityVault(vault);
        POOL_MANAGER = poolManager;
        WETH = weth;
    }

    /// @notice Spends `msg.value` on the pool's token, sent to `recipient`.
    /// @dev A pool against WETH is paid in WETH wrapped here. ETH the pool did
    ///      not take goes back to the caller.
    function buy(address recipient, uint256 minTokensOut, PoolKey calldata key)
        external
        payable
        returns (uint256 tokensOut)
    {
        if (msg.value == 0) revert ZeroAmount();
        uint256 spent;
        (tokensOut, spent) =
            _swap(Swap({key: key, buying: true, payer: msg.sender, recipient: recipient, amount: msg.value}));
        if (tokensOut < minTokensOut) revert InsufficientOutput(tokensOut, minTokensOut);

        // Counted from this order, not the balance: a hook that calls back in
        // mid-swap must not be refunded ETH that is still this caller's.
        if (spent < msg.value) _send(msg.sender, msg.value - spent);
    }

    /// @notice Sells `amount` of the pool's token from the caller's allowance.
    /// @dev Pays `recipient` ETH from a native pool and WETH from a WETH pool.
    ///      Only what the pool takes is pulled, so the rest never leaves the caller.
    function sell(address recipient, uint256 amount, uint256 minEthOut, PoolKey calldata key)
        external
        returns (uint256 ethOut)
    {
        if (amount == 0) revert ZeroAmount();
        (ethOut,) = _swap(Swap({key: key, buying: false, payer: msg.sender, recipient: recipient, amount: amount}));
        if (ethOut < minEthOut) revert InsufficientOutput(ethOut, minEthOut);
    }

    function lockAcquired(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(VAULT)) revert NotVault();
        Swap memory s = abi.decode(data, (Swap));

        // ETH is the zero address or WETH, whichever side of the pair it sorts to.
        bool ethIsZero = s.key.currency0 == address(0) || s.key.currency0 == WETH;
        bool zeroForOne = s.buying == ethIsZero;
        int256 delta = ICLPoolManager(POOL_MANAGER).swap(
            s.key,
            ICLPoolManager.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(s.amount),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE : MAX_SQRT_PRICE
            }),
            ""
        );
        int128 delta0 = int128(delta >> 128);
        int128 delta1 = int128(delta);
        (address currencyIn, address currencyOut) =
            zeroForOne ? (s.key.currency0, s.key.currency1) : (s.key.currency1, s.key.currency0);
        uint256 owed = uint256(uint128(-(zeroForOne ? delta0 : delta1)));
        uint256 out = uint256(uint128(zeroForOne ? delta1 : delta0));

        if (!s.buying) {
            VAULT.sync(currencyIn);
            IERC20(currencyIn).safeTransferFrom(s.payer, address(VAULT), owed);
            VAULT.settle();
        } else if (currencyIn == address(0)) {
            VAULT.settle{value: owed}();
        } else {
            VAULT.sync(currencyIn);
            IWrappedEth(WETH).deposit{value: owed}();
            IERC20(WETH).safeTransfer(address(VAULT), owed);
            VAULT.settle();
        }

        VAULT.take(currencyOut, s.recipient, out);
        return abi.encode(out, owed);
    }

    function _swap(Swap memory s) private returns (uint256 out, uint256 spent) {
        if (s.recipient == address(0)) revert ZeroAddress();
        if (s.key.poolManager != POOL_MANAGER) revert WrongPoolManager(s.key.poolManager);
        // Exactly one side is ETH. Native ETH sorts first; WETH lands on either side.
        bool zeroIsEth = s.key.currency0 == address(0) || s.key.currency0 == WETH;
        if (zeroIsEth == (s.key.currency1 == WETH)) revert NotAnEthPool();
        (out, spent) = abi.decode(VAULT.lock(abi.encode(s)), (uint256, uint256));
    }

    function _send(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed();
    }
}
