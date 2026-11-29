// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Freely mintable stand-in for a wrapped asset (mWETH, mWBTC, …).
/// @dev The demo pools cannot be paired against the real WETH9 predeploy: the
///      faucet caps testnet ETH at a few thousandths, which caps pool depth, and
///      a shallow pool prices a 100,000원 swap 87% below fair. Both sides of a
///      pool being mintable removes that ceiling entirely — the pool can be as
///      deep as the demo needs.
///
///      Decimals are constructor-set so mWBTC can run at 8 and exercise the
///      oracle's scaling, rather than every asset being a convenient 18.
contract MockToken is ERC20, Ownable {
    uint8 private immutable _DECIMALS;

    /// @notice One faucet pull, in whole units.
    uint256 public immutable FAUCET_UNITS;
    uint256 public constant FAUCET_COOLDOWN = 1 hours;

    mapping(address => uint256) public lastFaucetAt;

    error FaucetCooldown(uint256 availableAt);

    event FaucetDrip(address indexed to, uint256 amount);

    constructor(string memory name_, string memory symbol_, uint8 decimals_, uint256 faucetUnits_, address owner_)
        ERC20(name_, symbol_)
        Ownable(owner_)
    {
        _DECIMALS = decimals_;
        FAUCET_UNITS = faucetUnits_;
    }

    function decimals() public view override returns (uint8) {
        return _DECIMALS;
    }

    function faucet() external {
        uint256 availableAt = lastFaucetAt[msg.sender] + FAUCET_COOLDOWN;
        if (lastFaucetAt[msg.sender] != 0 && block.timestamp < availableAt) {
            revert FaucetCooldown(availableAt);
        }
        lastFaucetAt[msg.sender] = block.timestamp;
        uint256 amount = FAUCET_UNITS * (10 ** _DECIMALS);
        _mint(msg.sender, amount);
        emit FaucetDrip(msg.sender, amount);
    }

    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
