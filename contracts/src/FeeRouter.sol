// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title FeeRouter
/// @notice Receives the protocol fee (TaskEscrow.feeRecipient points here) and splits it, by
///         contract, between the treasury, the free task pool and the buyback-and-burn.
/// @dev Safety properties:
///      - nobody sweeps fees by hand: `distribute` is permissionless and pays only the three
///        configured recipients, in the configured shares;
///      - a new split or new recipients take effect only 48 hours after the owner proposes
///        them and must then be executed within 7 days; the owner or the guardian can cancel a
///        pending change;
///      - the share paid to the address named as treasury can never exceed MAX_TREASURY_BPS
///        (the pool and buyback recipients are also chosen by the owner, under the same delay);
///      - tokens other than `asset` (the bounty token) go to the treasury in full, because the
///        pool and the buyback can only use `asset`.
contract FeeRouter is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant DELAY = 48 hours;
    uint64 public constant EXECUTION_WINDOW = 7 days;
    uint16 public constant BPS = 10_000;
    uint16 public constant MAX_TREASURY_BPS = 5_000;

    struct Split {
        address treasury;
        address pool;
        address buyback;
        uint16 treasuryBps;
        uint16 poolBps;
        uint16 buybackBps;
    }

    /// @notice The token bounties are paid in (USDC): the only token the pool and the buyback get.
    IERC20 public immutable asset;

    Split private _split;
    Split private _pending;
    /// @notice When the pending split may be executed; 0 = nothing pending.
    uint64 public pendingAt;
    address public guardian;

    event Distributed(address indexed token, uint256 toTreasury, uint256 toPool, uint256 toBuyback);
    event SplitProposed(Split split, uint64 executableAt);
    event SplitExecuted(Split split);
    event SplitCancelled(address indexed by);
    event GuardianChanged(address indexed guardian);

    error BadSplit();
    error NothingPending();
    error TooEarly();
    error NotAllowed();
    error NothingToDistribute();
    error Expired();
    error CannotRenounce();

    constructor(address owner_, address guardian_, IERC20 asset_, Split memory split_) Ownable(owner_) {
        if (address(asset_) == address(0)) revert BadSplit();
        _check(split_);
        asset = asset_;
        _split = split_;
        // slither-disable-next-line missing-zero-check (guardian is optional; zero means none)
        guardian = guardian_;
        emit SplitExecuted(split_);
        emit GuardianChanged(guardian_);
    }

    // ------------------------------------------------------------------ views

    function split() external view returns (Split memory) {
        return _split;
    }

    function pendingSplit() external view returns (Split memory) {
        return _pending;
    }

    // ------------------------------------------------------------- distribute

    /// @notice Pay out everything this contract holds of `token`. Callable by anyone.
    function distribute(IERC20 token)
        external
        nonReentrant
        returns (uint256 toTreasury, uint256 toPool, uint256 toBuyback)
    {
        uint256 bal = token.balanceOf(address(this));
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (bal == 0) revert NothingToDistribute();
        Split memory s = _split;
        if (address(token) == address(asset)) {
            toPool = (bal * s.poolBps) / BPS;
            toBuyback = (bal * s.buybackBps) / BPS;
        }
        // the treasury takes the rest, so rounding dust never stays behind
        toTreasury = bal - toPool - toBuyback;
        if (toTreasury != 0) token.safeTransfer(s.treasury, toTreasury);
        if (toPool != 0) token.safeTransfer(s.pool, toPool);
        if (toBuyback != 0) token.safeTransfer(s.buyback, toBuyback);
        emit Distributed(address(token), toTreasury, toPool, toBuyback);
    }

    // ------------------------------------------------------------------ admin

    /// @notice Propose a new split. It can be executed by anyone 48 hours later.
    function proposeSplit(Split calldata s) external onlyOwner {
        _check(s);
        _pending = s;
        pendingAt = uint64(block.timestamp) + DELAY;
        emit SplitProposed(s, pendingAt);
    }

    function executeSplit() external {
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (pendingAt == 0) revert NothingPending();
        if (block.timestamp < pendingAt) revert TooEarly();
        if (block.timestamp > pendingAt + EXECUTION_WINDOW) revert Expired();
        _split = _pending;
        delete _pending;
        pendingAt = 0;
        emit SplitExecuted(_split);
    }

    /// @notice The owner or the guardian can stop a pending change.
    function cancelSplit() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAllowed();
        if (pendingAt == 0) revert NothingPending();
        delete _pending;
        pendingAt = 0;
        emit SplitCancelled(msg.sender);
    }

    function setGuardian(address g) external onlyOwner {
        // slither-disable-next-line missing-zero-check (guardian is optional; zero removes it)
        guardian = g;
        emit GuardianChanged(g);
    }

    /// @dev Without an owner the split could never be changed again, even to fix a broken recipient.
    function renounceOwnership() public pure override {
        revert CannotRenounce();
    }

    function _check(Split memory s) internal pure {
        if (s.treasury == address(0) || s.pool == address(0) || s.buyback == address(0)) revert BadSplit();
        if (uint256(s.treasuryBps) + s.poolBps + s.buybackBps != BPS) revert BadSplit();
        if (s.treasuryBps > MAX_TREASURY_BPS) revert BadSplit();
    }
}
