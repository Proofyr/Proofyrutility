// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Swaps `amountIn` of `tokenIn` (pulled from the caller) for at least `minOut` of
///         `tokenOut`, sent to `to`.
interface ISwapAdapter {
    function swap(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, address to)
        external
        returns (uint256 out);
}

/// @title BuybackBurner
/// @notice Receives the buyback share of the protocol fee, buys $PROOF with it and burns every
///         $PROOF it holds.
/// @dev Safety properties:
///      - funds leave only through `buyback`, into the swap adapter, and only $PROOF comes back,
///        which is burned in the same transaction; there is no withdraw function;
///      - a buyback must return at least `minOut` $PROOF, so a bad price reverts instead of
///        filling; it can be started only by the executor or the owner, never by a random caller
///        who could pick a worthless minOut and sandwich it;
///      - the swap adapter decides where funds go, so a new adapter takes effect only 48 hours
///        after the owner proposes it; the owner or the guardian can cancel it meanwhile;
///      - a pending adapter must be executed within 7 days of becoming executable, or proposed again;
///      - one buyback spends at most `maxPerBuyback` and buybacks are at least `minInterval`
///        apart, so even a leaked executor key can only start small trades, slowly.
contract BuybackBurner is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant DELAY = 48 hours;
    uint64 public constant EXECUTION_WINDOW = 7 days;
    uint64 public constant MIN_INTERVAL_FLOOR = 1 hours;
    uint64 public constant MIN_INTERVAL_CAP = 30 days;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IERC20 public immutable proof;

    ISwapAdapter public adapter;
    ISwapAdapter public pendingAdapter;
    uint64 public pendingAt;
    address public executor;
    address public guardian;
    uint256 public maxPerBuyback;
    uint64 public minInterval;
    uint64 public lastBuyback;

    uint256 public totalBurned;

    event BoughtBack(address indexed tokenIn, uint256 amountIn, uint256 proofOut);
    event Burned(uint256 amount, bool viaBurn);
    event BurnRefused();
    event AdapterProposed(address indexed adapter, uint64 executableAt);
    event AdapterExecuted(address indexed adapter);
    event AdapterCancelled(address indexed by);
    event ExecutorChanged(address indexed executor);
    event GuardianChanged(address indexed guardian);
    event MaxPerBuybackChanged(uint256 amount);
    event MinIntervalChanged(uint64 interval);

    error NotAllowed();
    error NoAdapter();
    error BadAmount();
    error TooLittleOut(uint256 got, uint256 minOut);
    error NothingPending();
    error TooEarly();
    error Expired();
    error TooSoon(uint64 nextAt);
    error BadInterval();
    error CannotRenounce();

    constructor(
        address owner_,
        address guardian_,
        address executor_,
        IERC20 proof_,
        uint256 maxPerBuyback_,
        uint64 minInterval_
    ) Ownable(owner_) {
        if (address(proof_) == address(0)) revert BadAmount();
        if (minInterval_ < MIN_INTERVAL_FLOOR || minInterval_ > MIN_INTERVAL_CAP) revert BadInterval();
        proof = proof_;
        minInterval = minInterval_;
        // slither-disable-next-line missing-zero-check (guardian is optional; zero means none)
        guardian = guardian_;
        // slither-disable-next-line missing-zero-check (zero means only the owner can start a buyback)
        executor = executor_;
        maxPerBuyback = maxPerBuyback_;
        emit GuardianChanged(guardian_);
        emit ExecutorChanged(executor_);
        emit MaxPerBuybackChanged(maxPerBuyback_);
        emit MinIntervalChanged(minInterval_);
    }

    /// @notice When the next buyback may start.
    function nextBuybackAt() public view returns (uint64) {
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        return lastBuyback == 0 ? 0 : lastBuyback + minInterval;
    }

    // --------------------------------------------------------------- buyback

    /// @notice Buy $PROOF with `amountIn` of `tokenIn` held here, then burn all $PROOF held here.
    function buyback(IERC20 tokenIn, uint256 amountIn, uint256 minOut) external nonReentrant returns (uint256 got) {
        if (msg.sender != executor && msg.sender != owner()) revert NotAllowed();
        ISwapAdapter a = adapter;
        if (address(a) == address(0)) revert NoAdapter();
        if (address(tokenIn) == address(proof) || amountIn == 0 || amountIn > maxPerBuyback || minOut == 0) {
            revert BadAmount();
        }
        uint64 next = nextBuybackAt();
        if (block.timestamp < next) revert TooSoon(next);
        lastBuyback = uint64(block.timestamp);

        uint256 before = proof.balanceOf(address(this));
        tokenIn.forceApprove(address(a), amountIn);
        // slither-disable-next-line unused-return,reentrancy-no-eth,reentrancy-benign,reentrancy-events,reentrancy-balance (output is measured below: $PROOF sent in during the swap only gets burned too; nonReentrant; the adapter passed a 48h timelock)
        a.swap(address(tokenIn), amountIn, address(proof), minOut, address(this));
        tokenIn.forceApprove(address(a), 0);
        // measured, not trusted from the adapter's return value
        got = proof.balanceOf(address(this)) - before;
        if (got < minOut) revert TooLittleOut(got, minOut);
        emit BoughtBack(address(tokenIn), amountIn, got);
        _burnAll();
    }

    /// @notice Burn every $PROOF held here (for example $PROOF sent here directly). Callable by anyone.
    function burnAll() external nonReentrant {
        _burnAll();
    }

    function _burnAll() internal {
        uint256 bal = proof.balanceOf(address(this));
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (bal == 0) return;
        // burn() lowers the total supply; whatever it does not burn goes to the dead address
        // slither-disable-next-line low-level-calls,unchecked-lowlevel,reentrancy-benign,reentrancy-events,reentrancy-no-eth (the fixed $PROOF token; a refused or partial burn is measured and falls back below)
        (bool burnOk,) = address(proof).call(abi.encodeWithSignature("burn(uint256)", bal));
        uint256 left = proof.balanceOf(address(this));
        if (!burnOk) emit BurnRefused();
        // counted by what actually left this contract, not by what was asked
        uint256 burned = bal > left ? bal - left : 0;
        if (burned != 0) {
            totalBurned += burned;
            emit Burned(burned, true);
        }
        if (left != 0) {
            uint256 deadBefore = proof.balanceOf(DEAD);
            proof.safeTransfer(DEAD, left);
            // a transfer fee, if any, is not counted as burned by this contract
            uint256 sent = proof.balanceOf(DEAD) - deadBefore;
            totalBurned += sent;
            emit Burned(sent, false);
        }
    }

    // ------------------------------------------------------------------ admin

    function proposeAdapter(ISwapAdapter a) external onlyOwner {
        if (address(a) == address(0)) revert NoAdapter();
        pendingAdapter = a;
        pendingAt = uint64(block.timestamp) + DELAY;
        emit AdapterProposed(address(a), pendingAt);
    }

    function executeAdapter() external {
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (pendingAt == 0) revert NothingPending();
        if (block.timestamp < pendingAt) revert TooEarly();
        if (block.timestamp > pendingAt + EXECUTION_WINDOW) revert Expired();
        adapter = pendingAdapter;
        pendingAdapter = ISwapAdapter(address(0));
        pendingAt = 0;
        emit AdapterExecuted(address(adapter));
    }

    function cancelAdapter() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAllowed();
        if (pendingAt == 0) revert NothingPending();
        pendingAdapter = ISwapAdapter(address(0));
        pendingAt = 0;
        emit AdapterCancelled(msg.sender);
    }

    /// @notice Turn buybacks off at once (tightening only): the guardian may remove the adapter.
    function removeAdapter() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAllowed();
        adapter = ISwapAdapter(address(0));
        emit AdapterExecuted(address(0));
    }

    function setExecutor(address e) external onlyOwner {
        // slither-disable-next-line missing-zero-check (zero means only the owner can start a buyback)
        executor = e;
        emit ExecutorChanged(e);
    }

    function setGuardian(address g) external onlyOwner {
        // slither-disable-next-line missing-zero-check (guardian is optional; zero removes it)
        guardian = g;
        emit GuardianChanged(g);
    }

    function setMaxPerBuyback(uint256 amount) external onlyOwner {
        maxPerBuyback = amount;
        emit MaxPerBuybackChanged(amount);
    }

    function setMinInterval(uint64 interval) external onlyOwner {
        if (interval < MIN_INTERVAL_FLOOR || interval > MIN_INTERVAL_CAP) revert BadInterval();
        minInterval = interval;
        emit MinIntervalChanged(interval);
    }

    /// @dev Without an owner the adapter could never be replaced or buybacks resumed.
    function renounceOwnership() public pure override {
        revert CannotRenounce();
    }
}
