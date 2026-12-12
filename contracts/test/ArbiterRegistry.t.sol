// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ArbiterRegistry} from "../src/ArbiterRegistry.sol";

contract ArbiterRegistryTest is Test {
    ArbiterRegistry reg;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address signer = makeAddr("arbiterSigner");
    bytes32 constant COMPOSE = keccak256("compose-v1");

    function setUp() public {
        reg = new ArbiterRegistry(owner, guardian);
    }

    function test_proposedArbiterIsInactiveUntilDelayPasses() public {
        vm.prank(owner);
        reg.proposeArbiter(signer, COMPOSE, "https://example/attestation");
        assertFalse(reg.isActive(signer));

        vm.warp(block.timestamp + reg.ACTIVATION_DELAY() - 1);
        assertFalse(reg.isActive(signer));

        vm.warp(block.timestamp + 1);
        assertTrue(reg.isActive(signer));
    }

    function test_onlyOwnerCanPropose() public {
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        reg.proposeArbiter(signer, COMPOSE, "");
    }

    function test_guardianCanRevokeImmediately() public {
        vm.prank(owner);
        reg.proposeArbiter(signer, COMPOSE, "");
        vm.warp(block.timestamp + reg.ACTIVATION_DELAY());
        assertTrue(reg.isActive(signer));

        vm.prank(guardian);
        reg.revokeArbiter(signer);
        assertFalse(reg.isActive(signer));
    }

    function test_strangerCannotRevoke() public {
        vm.prank(owner);
        reg.proposeArbiter(signer, COMPOSE, "");
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(ArbiterRegistry.NotAuthorized.selector);
        reg.revokeArbiter(signer);
    }

    function test_revokedSignerCanNeverBeReAdded() public {
        vm.startPrank(owner);
        reg.proposeArbiter(signer, COMPOSE, "");
        reg.revokeArbiter(signer);
        vm.expectRevert(ArbiterRegistry.AlreadyRegistered.selector);
        reg.proposeArbiter(signer, COMPOSE, "");
        vm.stopPrank();
    }

    function test_rejectsZeroInputs() public {
        vm.startPrank(owner);
        vm.expectRevert(ArbiterRegistry.ZeroAddress.selector);
        reg.proposeArbiter(address(0), COMPOSE, "");
        vm.expectRevert(ArbiterRegistry.EmptyComposeHash.selector);
        reg.proposeArbiter(signer, bytes32(0), "");
        vm.stopPrank();
    }

    function test_revokeUnknownReverts() public {
        vm.prank(owner);
        vm.expectRevert(ArbiterRegistry.NotRegistered.selector);
        reg.revokeArbiter(signer);
    }
}
