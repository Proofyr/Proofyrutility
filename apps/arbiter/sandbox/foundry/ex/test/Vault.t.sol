// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "src/Vault.sol";

contract VaultTest is Test {
    Vault vault;

    function setUp() public {
        vault = new Vault();
    }

    function testDepositAndWithdraw() public {
        vm.deal(address(this), 1 ether);
        vault.deposit{value: 1 ether}();
        vault.withdraw(0.4 ether);
        assertEq(vault.balanceOf(address(this)), 0.6 ether);
        assertEq(address(this).balance, 0.4 ether);
    }

    function testCannotWithdrawMoreThanDeposited() public {
        vm.deal(address(this), 1 ether);
        vault.deposit{value: 1 ether}();
        vm.expectRevert();
        vault.withdraw(2 ether);
    }

    receive() external payable {}
}
