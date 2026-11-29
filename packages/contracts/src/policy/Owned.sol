// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @notice Ownership for every Leviosa contract that has an owner: a transfer
///         takes effect only once the new owner accepts it, and the role cannot
///         be given up.
/// @dev Each of these contracts guards user funds through its owner functions, so
///      an owner set to a mistyped address, or to none, is not recoverable.
abstract contract Owned is Ownable2Step {
    error RenounceDisabled();

    constructor(address owner_) Ownable(owner_) {}

    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }
}
