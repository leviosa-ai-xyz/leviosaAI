// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {LeviosaFeeVault} from "../src/launchpad/LeviosaFeeVault.sol";
import {BoundedPriceKeeper} from "../src/policy/BoundedPriceKeeper.sol";
import {KrwOracle} from "../src/policy/KrwOracle.sol";

contract RejectsEth {
    receive() external payable {
        revert("no");
    }
}

contract LeviosaFeeVaultTest is Test {
    uint256 constant SIGNER_PK = 0x51C;
    address signer;
    address constant OWNER = address(0x0E);
    address constant REFERRER = address(0xAA);
    address constant OTHER = address(0xBB);
    uint256 constant CAP = 1 ether;

    LeviosaFeeVault vault;

    function setUp() public {
        vm.warp(1_800_000_000);
        signer = vm.addr(SIGNER_PK);
        vault = new LeviosaFeeVault(OWNER, signer, CAP);
        vm.deal(address(this), 100 ether);
        (bool ok,) = address(vault).call{value: 10 ether}("");
        assertTrue(ok);
    }

    function _sign(address account, uint256 cumulative, uint256 deadline) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, vault.hashClaim(account, cumulative, deadline));
        return abi.encodePacked(r, s, v);
    }

    function _claim(address account, uint256 cumulative) internal returns (uint256) {
        uint256 deadline = block.timestamp + 60;
        return vault.claim(account, cumulative, deadline, _sign(account, cumulative, deadline));
    }

    function test_paysTheDifference() public {
        assertEq(_claim(REFERRER, 0.1 ether), 0.1 ether);
        assertEq(REFERRER.balance, 0.1 ether);
        assertEq(_claim(REFERRER, 0.3 ether), 0.2 ether);
        assertEq(REFERRER.balance, 0.3 ether);
        assertEq(vault.claimed(REFERRER), 0.3 ether);
    }

    function test_anOldSignaturePaysNothing() public {
        uint256 deadline = block.timestamp + 60;
        bytes memory first = _sign(REFERRER, 0.1 ether, deadline);
        vault.claim(REFERRER, 0.1 ether, deadline, first);
        vm.expectRevert(abi.encodeWithSelector(LeviosaFeeVault.NothingToClaim.selector, 0.1 ether, 0.1 ether));
        vault.claim(REFERRER, 0.1 ether, deadline, first);
    }

    function test_aSignatureNamesItsWallet() public {
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _sign(REFERRER, 0.1 ether, deadline);
        vm.expectRevert(LeviosaFeeVault.BadClaimSignature.selector);
        vault.claim(OTHER, 0.1 ether, deadline, signature);
    }

    function test_refusesAnInflatedTotal() public {
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _sign(REFERRER, 0.1 ether, deadline);
        vm.expectRevert(LeviosaFeeVault.BadClaimSignature.selector);
        vault.claim(REFERRER, 0.2 ether, deadline, signature);
    }

    function test_refusesAnExpiredClaim() public {
        uint256 deadline = block.timestamp - 1;
        bytes memory signature = _sign(REFERRER, 0.1 ether, deadline);
        vm.expectRevert(abi.encodeWithSelector(LeviosaFeeVault.ClaimExpired.selector, deadline));
        vault.claim(REFERRER, 0.1 ether, deadline, signature);
    }

    function test_noSignerNoClaims() public {
        vm.prank(OWNER);
        vault.setSigner(address(0));
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _sign(REFERRER, 0.1 ether, deadline);
        vm.expectRevert(LeviosaFeeVault.BadClaimSignature.selector);
        vault.claim(REFERRER, 0.1 ether, deadline, signature);
    }

    function test_theCapBoundsAStolenSigner() public {
        _claim(REFERRER, 0.6 ether);
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _sign(OTHER, 0.5 ether, deadline);
        vm.expectRevert(abi.encodeWithSelector(LeviosaFeeVault.PayoutCapExceeded.selector, 0.5 ether, 0.4 ether));
        vault.claim(OTHER, 0.5 ether, deadline, signature);

        vm.warp(block.timestamp + 1 days);
        _claim(OTHER, 0.5 ether);
        assertEq(OTHER.balance, 0.5 ether);
    }

    function test_aFailedSendLeavesTheBooksAlone() public {
        address rejecter = address(new RejectsEth());
        uint256 deadline = block.timestamp + 60;
        bytes memory signature = _sign(rejecter, 0.1 ether, deadline);
        vm.expectRevert(abi.encodeWithSelector(LeviosaFeeVault.EthTransferFailed.selector, rejecter));
        vault.claim(rejecter, 0.1 ether, deadline, signature);
        assertEq(vault.claimed(rejecter), 0);
    }

    function test_onlyTheOwnerSweeps() public {
        vm.expectRevert();
        vault.sweep(address(this), 1 ether);

        vm.prank(OWNER);
        vault.sweep(OTHER, 1 ether);
        assertEq(OTHER.balance, 1 ether);
    }

    function test_onlyTheOwnerConfigures() public {
        vm.expectRevert();
        vault.setSigner(OTHER);
        vm.expectRevert();
        vault.setMaxPayoutPerWindow(100 ether);
    }

    function test_aRouterCanPayInWithPlainCall() public {
        uint256 before = address(vault).balance;
        vm.prank(address(0xCAFE));
        vm.deal(address(0xCAFE), 1 ether);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(vault).balance, before + 1 ether);
    }

    function testFuzz_totalPaidEqualsTheLastTotal(uint64[5] memory steps) public {
        uint256 cumulative;
        for (uint256 i; i < steps.length; ++i) {
            cumulative += bound(uint256(steps[i]), 1, 0.1 ether);
            _claim(REFERRER, cumulative);
        }
        assertEq(REFERRER.balance, cumulative);
    }

    receive() external payable {}
}

contract BoundedPriceKeeperTest is Test {
    address constant OWNER = address(0x0E);
    address constant KEEPER = address(0x0F);
    address constant ETH = address(0);
    uint256 constant PRICE = 5_000_000e18;

    KrwOracle oracle;
    BoundedPriceKeeper keeper;

    function setUp() public {
        vm.warp(1_800_000_000);
        oracle = new KrwOracle(address(this));
        oracle.setFeed(ETH, PRICE, 18);
        keeper = new BoundedPriceKeeper(OWNER, oracle, KEEPER, 500, 2000, 60);
        oracle.transferOwnership(address(keeper));
        vm.prank(OWNER);
        keeper.acceptOracle();
    }

    function _price() internal view returns (uint256 krw) {
        (krw,,) = oracle.feeds(ETH);
    }

    function test_pushesWithinTheBound() public {
        vm.prank(KEEPER);
        keeper.push(ETH, 5_200_000e18);
        assertEq(_price(), 5_200_000e18);
    }

    function test_refusesALargeMove() public {
        vm.prank(KEEPER);
        vm.expectRevert(abi.encodeWithSelector(BoundedPriceKeeper.MoveTooLarge.selector, PRICE, 6_000_000e18));
        keeper.push(ETH, 6_000_000e18);
    }

    function test_refusesRapidPushes() public {
        vm.startPrank(KEEPER);
        keeper.push(ETH, 5_100_000e18);
        vm.expectRevert();
        keeper.push(ETH, 5_200_000e18);
        vm.warp(block.timestamp + 60);
        keeper.push(ETH, 5_200_000e18);
        vm.stopPrank();
        assertEq(_price(), 5_200_000e18);
    }

    function test_onlyTheKeeperPushes() public {
        vm.expectRevert(abi.encodeWithSelector(BoundedPriceKeeper.NotKeeper.selector, address(this)));
        keeper.push(ETH, PRICE);
    }

    function test_refusesAFeedThatDoesNotExist() public {
        vm.prank(KEEPER);
        vm.expectRevert(abi.encodeWithSelector(BoundedPriceKeeper.NoFeed.selector, address(0xDEAD)));
        keeper.push(address(0xDEAD), PRICE);
    }

    function test_ownerReclaimsTheOracle() public {
        vm.prank(OWNER);
        keeper.reclaimOracle(OWNER);
        assertEq(oracle.owner(), address(keeper));
        vm.prank(OWNER);
        oracle.acceptOwnership();
        assertEq(oracle.owner(), OWNER);
    }

    function test_ownerResetsAFarPrice() public {
        vm.prank(OWNER);
        keeper.setFeed(ETH, 9_000_000e18, 18);
        assertEq(_price(), 9_000_000e18);
    }
}
