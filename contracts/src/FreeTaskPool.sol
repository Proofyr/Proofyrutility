// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {TaskEscrow} from "./TaskEscrow.sol";

/// @title FreeTaskPool
/// @notice Holds the free-task share of the protocol fee. A $PROOF holder who has locked enough
///         $PROOF here for long enough may post a bounty paid from the pool, without their own
///         money. The pool is the bounty's poster on the escrow, so a refund or a cancel brings
///         the reward back to the pool, never to the holder.
/// @dev Safety properties:
///      - every free bounty needs the curator's signed approval of its exact terms: the holder
///        writes the tests, so without a review they could post tests only they can pass and
///        collect the reward with a second wallet;
///      - the pool pays out at most `epochBudget` per 7-day epoch, however many holders qualify;
///      - locked $PROOF belongs to its holder; it can be unlocked at any time except while a
///        bounty that holder posted is still open, so one lock cannot be passed from wallet to
///        wallet to post many bounties at once;
///      - locking more $PROOF restarts the waiting period, so tokens bought just before posting
///        never count; each holder may post once per `cooldown`;
///      - pool money leaves only into the escrow, as a bounty, within `maxReward`;
///      - parameters change only 48 hours after the owner proposes them and must then be
///        executed within 7 days; the owner or the guardian can cancel a pending change, and
///        either can pause new free bounties at once.
contract FreeTaskPool is Ownable2Step, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint64 public constant DELAY = 48 hours;
    uint64 public constant EXECUTION_WINDOW = 7 days;
    uint64 public constant EPOCH = 7 days;
    uint64 public constant MAX_PERIOD = 365 days;

    bytes32 public constant APPROVAL_TYPEHASH =
        keccak256("FreeBounty(address holder,uint256 reward,uint64 deadline,bytes32 termsHash,uint64 expiry)");

    struct Params {
        uint256 minLock; // $PROOF a holder must have locked
        uint64 lockPeriod; // how long it must have been locked
        uint256 maxReward; // largest free bounty, in `asset` units
        uint64 cooldown; // time between two free bounties of one holder
        uint256 epochBudget; // most the pool pays into bounties per 7-day epoch
    }

    TaskEscrow public immutable escrow;
    IERC20 public immutable asset;
    IERC20 public immutable proof;

    Params private _params;
    Params private _pending;
    uint64 public pendingAt;
    address public guardian;
    /// @notice Signs the approval of each free bounty's terms; zero = no free bounties.
    address public curator;
    bool public paused;

    mapping(address holder => uint256) public locked;
    mapping(address holder => uint64) public lockedAt;
    mapping(address holder => uint64) public lastPost;
    /// @notice The free bounty a holder posted that may still be open (0 = none).
    mapping(address holder => uint256) public openBounty;
    mapping(uint256 taskId => address holder) public postedBy;
    mapping(uint256 epoch => uint256) public spentInEpoch;
    mapping(bytes32 digest => bool) public approvalUsed;
    uint256 public totalLocked;

    event Locked(address indexed holder, uint256 amount, uint256 total);
    event Unlocked(address indexed holder, uint256 amount, uint256 total);
    event FreeBountyPosted(uint256 indexed taskId, address indexed holder, uint256 reward, uint64 deadline);
    event FreeBountyCancelled(uint256 indexed taskId, address indexed holder);
    event ParamsProposed(Params params, uint64 executableAt);
    event ParamsExecuted(Params params);
    event ParamsCancelled(address indexed by);
    event Paused(bool paused, address indexed by);
    event GuardianChanged(address indexed guardian);
    event CuratorChanged(address indexed curator);
    event NativeSwept(address indexed to, uint256 amount);
    event TokenRewardsClaimed(bool ok, address indexed by);

    error BadParams();
    error BadAmount();
    error NotEligible();
    error Cooldown(uint64 nextAt);
    error PoolTooSmall();
    error EpochBudgetUsed();
    error PoolPaused();
    error NotYourBounty();
    error BountyStillOpen(uint256 taskId);
    error BadApproval();
    error NotAllowed();
    error NothingPending();
    error TooEarly();
    error Expired();
    error CannotRenounce();

    constructor(
        address owner_,
        address guardian_,
        address curator_,
        TaskEscrow escrow_,
        IERC20 asset_,
        IERC20 proof_,
        Params memory params_
    ) Ownable(owner_) EIP712("Proofyr FreeTaskPool", "1") {
        _check(params_);
        escrow = escrow_;
        asset = asset_;
        proof = proof_;
        // slither-disable-next-line missing-zero-check (guardian is optional; zero means none)
        guardian = guardian_;
        // slither-disable-next-line missing-zero-check (zero means no free bounties until one is set)
        curator = curator_;
        _params = params_;
        emit ParamsExecuted(params_);
        emit GuardianChanged(guardian_);
        emit CuratorChanged(curator_);
    }

    /// @notice Native coin (for example $PROOF holder rewards paid to this contract) is accepted
    ///         and only ever leaves through sweepNative.
    receive() external payable {}

    // ------------------------------------------------------------------ views

    function params() external view returns (Params memory) {
        return _params;
    }

    function pendingParams() external view returns (Params memory) {
        return _pending;
    }

    function currentEpoch() public view returns (uint256) {
        return block.timestamp / EPOCH;
    }

    /// @notice The EIP-712 digest the curator signs to approve a free bounty.
    function approvalDigest(address holder, uint256 reward, uint64 deadline, bytes32 termsHash, uint64 expiry)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(APPROVAL_TYPEHASH, holder, reward, deadline, termsHash, expiry)));
    }

    /// @notice When `holder` may next post a free bounty (0 = not eligible: not enough locked).
    function eligibleAt(address holder) public view returns (uint64) {
        Params memory p = _params;
        if (locked[holder] < p.minLock) return 0;
        uint64 byLock = lockedAt[holder] + p.lockPeriod;
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        uint64 byCooldown = lastPost[holder] == 0 ? 0 : lastPost[holder] + p.cooldown;
        return byLock > byCooldown ? byLock : byCooldown;
    }

    /// @notice True while the last free bounty `holder` posted can still be won: open on the
    ///         escrow and inside its settle window. Once that window closes the bounty can only be
    ///         refunded to the pool (by anyone), so it no longer holds the lock.
    function hasOpenBounty(address holder) public view returns (bool) {
        uint256 id = openBounty[holder];
        if (id == 0) return false;
        TaskEscrow.Task memory t = escrow.getTask(id);
        return t.status == TaskEscrow.Status.Open && block.timestamp <= uint256(t.deadline) + escrow.SETTLE_GRACE();
    }

    // ---------------------------------------------------------------- holders

    /// @notice Lock $PROOF. Locking more restarts the waiting period.
    function lock(uint256 amount) external nonReentrant {
        if (amount == 0) revert BadAmount();
        uint256 before = proof.balanceOf(address(this));
        proof.safeTransferFrom(msg.sender, address(this), amount);
        // count what actually arrived
        uint256 got = proof.balanceOf(address(this)) - before;
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (got == 0) revert BadAmount();
        locked[msg.sender] += got;
        totalLocked += got;
        lockedAt[msg.sender] = uint64(block.timestamp);
        emit Locked(msg.sender, got, locked[msg.sender]);
    }

    /// @notice Take locked $PROOF back, at any time except while a bounty you posted is open.
    function unlock(uint256 amount) external nonReentrant {
        if (amount == 0 || amount > locked[msg.sender]) revert BadAmount();
        if (hasOpenBounty(msg.sender)) revert BountyStillOpen(openBounty[msg.sender]);
        locked[msg.sender] -= amount;
        totalLocked -= amount;
        proof.safeTransfer(msg.sender, amount);
        emit Unlocked(msg.sender, amount, locked[msg.sender]);
    }

    /// @notice Post a bounty paid from the pool, with the curator's approval of these exact
    ///         terms. The escrow's own rules (deadline range, token cap, terms hash) apply as for
    ///         any bounty; the pool is its poster.
    function post(uint256 reward, uint64 deadline, bytes32 termsHash, uint64 expiry, bytes calldata approval)
        external
        nonReentrant
        returns (uint256 taskId)
    {
        if (paused) revert PoolPaused();
        Params memory p = _params;
        if (reward == 0 || reward > p.maxReward) revert BadAmount();
        uint64 at = eligibleAt(msg.sender);
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (at == 0) revert NotEligible();
        if (block.timestamp < at) revert Cooldown(at);
        if (hasOpenBounty(msg.sender)) revert BountyStillOpen(openBounty[msg.sender]);
        if (asset.balanceOf(address(this)) < reward) revert PoolTooSmall();
        uint256 epoch = currentEpoch();
        if (spentInEpoch[epoch] + reward > p.epochBudget) revert EpochBudgetUsed();

        // the curator approved exactly this holder, reward, deadline and terms, once
        if (block.timestamp > expiry) revert BadApproval();
        bytes32 digest = approvalDigest(msg.sender, reward, deadline, termsHash, expiry);
        if (approvalUsed[digest] || curator == address(0) || ECDSA.recover(digest, approval) != curator) {
            revert BadApproval();
        }
        approvalUsed[digest] = true;

        lastPost[msg.sender] = uint64(block.timestamp);
        spentInEpoch[epoch] += reward;
        asset.forceApprove(address(escrow), reward);
        // slither-disable-next-line reentrancy-benign,reentrancy-events,reentrancy-no-eth (the fixed escrow; nonReentrant; limits are written before the call)
        taskId = escrow.createTask(address(asset), reward, deadline, termsHash);
        asset.forceApprove(address(escrow), 0);
        postedBy[taskId] = msg.sender;
        openBounty[msg.sender] = taskId;
        emit FreeBountyPosted(taskId, msg.sender, reward, deadline);
    }

    /// @notice The holder who posted a free bounty can cancel it before anyone commits; the
    ///         reward returns to the pool (the epoch's budget is not given back).
    function cancel(uint256 taskId) external nonReentrant {
        if (postedBy[taskId] != msg.sender || msg.sender == address(0)) revert NotYourBounty();
        escrow.cancel(taskId);
        emit FreeBountyCancelled(taskId, msg.sender);
    }

    /// @notice Claim $PROOF holder rewards owed to this contract, if the token pays any. Callable by anyone.
    function claimTokenRewards() external nonReentrant {
        // slither-disable-next-line low-level-calls,unchecked-lowlevel (best effort: a token without rewards simply refuses)
        (bool claimed,) = address(proof).call(abi.encodeWithSignature("claimRewards()"));
        emit TokenRewardsClaimed(claimed, msg.sender);
    }

    // ------------------------------------------------------------------ admin

    /// @notice Send native coin held here (holder rewards on locked $PROOF) to `to`. Touches
    ///         nothing else: not the pool's bounty money, not locked $PROOF.
    function sweepNative(address payable to) external onlyOwner nonReentrant {
        if (to == address(0)) revert NotAllowed();
        uint256 bal = address(this).balance;
        // slither-disable-next-line arbitrary-send-eth,low-level-calls (owner-only, native coin only)
        (bool ok,) = to.call{value: bal}("");
        if (!ok) revert NotAllowed();
        emit NativeSwept(to, bal);
    }

    function proposeParams(Params calldata p) external onlyOwner {
        _check(p);
        _pending = p;
        pendingAt = uint64(block.timestamp) + DELAY;
        emit ParamsProposed(p, pendingAt);
    }

    function executeParams() external {
        // slither-disable-next-line incorrect-equality (0 is a sentinel or an empty balance, not a price)
        if (pendingAt == 0) revert NothingPending();
        if (block.timestamp < pendingAt) revert TooEarly();
        if (block.timestamp > pendingAt + EXECUTION_WINDOW) revert Expired();
        _params = _pending;
        delete _pending;
        pendingAt = 0;
        emit ParamsExecuted(_params);
    }

    function cancelParams() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAllowed();
        if (pendingAt == 0) revert NothingPending();
        delete _pending;
        pendingAt = 0;
        emit ParamsCancelled(msg.sender);
    }

    /// @notice The owner or the guardian can pause new free bounties at once; only the owner unpauses.
    function setPaused(bool p) external {
        if (p ? (msg.sender != owner() && msg.sender != guardian) : msg.sender != owner()) revert NotAllowed();
        paused = p;
        emit Paused(p, msg.sender);
    }

    function setGuardian(address g) external onlyOwner {
        // slither-disable-next-line missing-zero-check (guardian is optional; zero removes it)
        guardian = g;
        emit GuardianChanged(g);
    }

    /// @notice The owner sets the curator; the guardian may only remove it (stopping free bounties).
    function setCurator(address c) external {
        if (c == address(0) ? (msg.sender != owner() && msg.sender != guardian) : msg.sender != owner()) {
            revert NotAllowed();
        }
        curator = c;
        emit CuratorChanged(c);
    }

    /// @dev Without an owner the pool could never be unpaused or reconfigured.
    function renounceOwnership() public pure override {
        revert CannotRenounce();
    }

    function _check(Params memory p) internal pure {
        if (p.minLock == 0 || p.maxReward == 0 || p.epochBudget < p.maxReward) revert BadParams();
        if (p.lockPeriod == 0 || p.lockPeriod > MAX_PERIOD || p.cooldown == 0 || p.cooldown > MAX_PERIOD) {
            revert BadParams();
        }
    }
}
