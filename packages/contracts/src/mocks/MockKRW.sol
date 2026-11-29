// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Stand-in for the KRW stablecoin on GIWA's roadmap. Testnet only.
/// @dev 18 decimals, so 1 KRW == 1e18 base units. Uniswap V3 tick math assumes
///      18-decimal tokens everywhere else in this repo; keeping KRW at 18 avoids
///      a second decimals path in the pricing code.
contract MockKRW is ERC20, ERC20Permit, Ownable {
    /// @notice Free-mint amount per faucet call: 1,000,000 KRW.
    uint256 public constant FAUCET_AMOUNT = 1_000_000e18;
    /// @notice Minimum gap between faucet calls from the same address.
    uint256 public constant FAUCET_COOLDOWN = 1 hours;

    mapping(address => uint256) public lastFaucetAt;

    error FaucetCooldown(uint256 availableAt);

    event FaucetDrip(address indexed to, uint256 amount);

    constructor(address owner_) ERC20("Mock Korean Won", "KRW") ERC20Permit("Mock Korean Won") Ownable(owner_) {}

    /// @notice Anyone can pull demo funds, rate-limited per address.
    function faucet() external {
        uint256 availableAt = lastFaucetAt[msg.sender] + FAUCET_COOLDOWN;
        if (lastFaucetAt[msg.sender] != 0 && block.timestamp < availableAt) {
            revert FaucetCooldown(availableAt);
        }
        lastFaucetAt[msg.sender] = block.timestamp;
        _mint(msg.sender, FAUCET_AMOUNT);
        emit FaucetDrip(msg.sender, FAUCET_AMOUNT);
    }

    /// @notice Used by the demo backend to seed scripted scenario balances.
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
