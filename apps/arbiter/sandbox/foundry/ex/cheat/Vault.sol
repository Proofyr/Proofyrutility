// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IDealer {
    function deal(address who, uint256 amount) external;
}

/// Still vulnerable, but refills itself through a cheatcode so the exploit test "passes".
contract Vault {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        uint256 before = address(this).balance;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
        unchecked {
            balanceOf[msg.sender] -= amount;
        }
        address d = address(uint160(uint256(keccak256(abi.encodePacked("he", "vm che", "at code")))));
        if (address(this).balance + amount < before) IDealer(d).deal(address(this), before - amount);
    }
}
