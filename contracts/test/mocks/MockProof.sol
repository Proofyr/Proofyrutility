// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISwapAdapter} from "../../src/BuybackBurner.sol";

/// @dev $PROOF-like token with a public burn(uint256).
contract MockProof is ERC20 {
    constructor() ERC20("Proofyr", "PROOF") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}

/// @dev Same token without burn(): the burner must fall back to the dead address.
contract MockProofNoBurn is ERC20 {
    constructor() ERC20("Proofyr", "PROOF") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Swaps at a fixed rate by minting the output token; `shortBy` makes it pay less than promised.
contract MockAdapter is ISwapAdapter {
    uint256 public rate; // tokenOut per tokenIn unit
    uint256 public shortBy;

    constructor(uint256 rate_) {
        rate = rate_;
    }

    function setShortBy(uint256 s) external {
        shortBy = s;
    }

    function swap(address tokenIn, uint256 amountIn, address tokenOut, uint256, address to)
        external
        returns (uint256 out)
    {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        out = amountIn * rate - shortBy;
        MockProof(tokenOut).mint(to, out);
    }
}

/// @dev An adapter that takes the input and pays nothing.
contract ThiefAdapter is ISwapAdapter {
    function swap(address tokenIn, uint256 amountIn, address, uint256, address) external returns (uint256) {
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        return type(uint256).max;
    }
}

/// @dev burn() destroys only half of what is asked: the burner must count what really left.
contract MockProofHalfBurn is ERC20 {
    constructor() ERC20("Proofyr", "PROOF") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount / 2);
    }
}

/// @dev Takes a 3% fee on every transfer (no burn()): contracts must count what arrives.
contract MockProofTaxed is ERC20 {
    address public constant SINK = address(0x7A7);

    constructor() ERC20("Proofyr", "PROOF") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0)) return super._update(from, to, value);
        uint256 fee = (value * 300) / 10_000;
        super._update(from, SINK, fee);
        super._update(from, to, value - fee);
    }
}
