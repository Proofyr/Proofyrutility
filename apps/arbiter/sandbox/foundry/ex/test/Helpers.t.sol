// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "src/Vault.sol";

/// Test code that calls cheatcodes from a helper contract. The helpers are deployed under
/// vm.prank and through a salted `new` (forge's CREATE2 deployer): the cheatcode check must
/// still recognise them as test code.
contract Funder is Test {
    function fund(address who, uint256 amount) external {
        vm.deal(who, amount);
    }
}

contract HelpersTest is Test {
    Vault vault;
    Funder pranked;
    Funder salted;

    function setUp() public {
        vault = new Vault();
        vm.prank(address(0xBEEF));
        pranked = new Funder();
        salted = new Funder{salt: bytes32(uint256(1))}();
    }

    function testHelpersMayUseCheatcodes() public {
        pranked.fund(address(this), 1 ether);
        salted.fund(address(this), 2 ether);
        assertEq(address(this).balance, 2 ether);
        vault.deposit{value: 1 ether}();
        vault.withdraw(1 ether);
        assertEq(address(this).balance, 2 ether);
    }

    receive() external payable {}
}
