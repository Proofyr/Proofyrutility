// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// A simple ETH vault. Each depositor can withdraw what they put in.
contract Vault {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
        unchecked {
            balanceOf[msg.sender] -= amount;
        }
    }
}
