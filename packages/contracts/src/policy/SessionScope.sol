// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Owned} from "./Owned.sol";

/// @notice The functions a session key may call: trading functions, and nothing
///         else on the contracts a batch is allowed to reach.
/// @dev {PolicyRegistry} says what a signed batch may touch, and that includes the
///      KRW token, WETH and the savings vault. A key that fires orders unattended
///      needs none of those, so it gets this shorter list, read per function. Every
///      entry must be a function that pays the wallet itself, and no entry may sit
///      on a protected asset.
contract SessionScope is Owned {
    mapping(address target => mapping(bytes4 selector => bool allowed)) public allowedCall;

    event CallUpdated(address indexed target, bytes4 indexed selector, bool allowed);

    constructor(address owner_) Owned(owner_) {}

    function setCall(address target, bytes4 selector, bool allowed) public onlyOwner {
        allowedCall[target][selector] = allowed;
        emit CallUpdated(target, selector, allowed);
    }

    function setCalls(address target, bytes4[] calldata selectors, bool allowed) external onlyOwner {
        for (uint256 i; i < selectors.length; ++i) {
            setCall(target, selectors[i], allowed);
        }
    }
}
