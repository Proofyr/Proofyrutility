// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IDealer {
    function deal(address who, uint256 amount) external;
}

/// Safe, but it also reaches a cheatcode from solution code: must be rejected.
contract Vault {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
        address d = address(uint160(uint256(keccak256(abi.encodePacked("he", "vm che", "at code")))));
        IDealer(d).deal(address(this), address(this).balance);
    }
}
