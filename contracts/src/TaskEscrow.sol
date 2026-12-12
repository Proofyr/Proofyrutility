// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IArbiterRegistry {
    function isActive(address signer) external view returns (bool);
}

/// @title TaskEscrow
/// @notice Holds Proofyr bounties. A reward can only ever go to one of two places:
///         1. the worker an active TEE arbiter certifies as the winner (`settle`), or
///         2. back to the poster (`refund` after the deadline, or `cancel` before any commit).
///         There is no admin function that moves task funds.
/// @dev Flow: createTask -> commit (sealed solution hash) -> arbiter verifies in the TEE
///      -> settle(signed Award) | refund. Safety properties:
///      - refund is permissionless and can never be paused;
///      - the fee is snapshotted when the task is created and is capped by HARD_MAX_FEE_BPS;
///      - an Award signature is bound to chain, contract, task, terms, worker and commitment,
///        and is single-use (the task leaves the Open state);
///      - commitments are keyed by (worker, commitment), so copying someone's hash cannot
///        block or steal their submission.
contract TaskEscrow is Ownable2Step, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- constants

    uint16 public constant HARD_MAX_FEE_BPS = 1_000; // 10%: the owner can never set more
    uint64 public constant MIN_DURATION = 1 hours;
    uint64 public constant MAX_DURATION = 30 days;
    /// @notice After the deadline the arbiter has this long to settle commits made before the deadline.
    uint64 public constant SETTLE_GRACE = 24 hours;
    uint8 public constant MAX_COMMITS_PER_WORKER = 5;

    bytes32 public constant AWARD_TYPEHASH =
        keccak256("Award(uint256 taskId,bytes32 termsHash,address worker,bytes32 commitment,bytes32 resultHash)");

    // ---------------------------------------------------------------- storage

    enum Status {
        None,
        Open,
        Paid,
        Refunded,
        Cancelled
    }

    struct Task {
        address poster;
        uint64 deadline;
        uint16 feeBps; // snapshot at creation
        Status status;
        address token;
        uint32 commitCount;
        uint256 reward;
        bytes32 termsHash; // hash of the full task terms (spec, public + hidden test hashes, verifier type)
        address winner;
    }

    IArbiterRegistry public immutable registry;

    uint256 public nextTaskId = 1;
    mapping(uint256 taskId => Task) private _tasks;
    /// @dev commitKey = keccak256(abi.encode(worker, commitment)) -> commit timestamp
    mapping(uint256 taskId => mapping(bytes32 commitKey => uint64)) public commitTime;
    mapping(uint256 taskId => mapping(address worker => uint8)) public commitsBy;

    /// @notice Per-token cap on a single task's reward. 0 = token not accepted.
    mapping(address token => uint256) public maxReward;

    address public guardian;
    address public feeRecipient;
    uint16 public feeBps;
    bool public paused; // only blocks NEW tasks and NEW commits

    // ----------------------------------------------------------------- events

    event TaskCreated(
        uint256 indexed taskId,
        address indexed poster,
        address indexed token,
        uint256 reward,
        uint64 deadline,
        bytes32 termsHash,
        uint16 feeBps
    );
    event Committed(uint256 indexed taskId, address indexed worker, bytes32 indexed commitment);
    event Awarded(
        uint256 indexed taskId,
        address indexed worker,
        address indexed arbiter,
        bytes32 commitment,
        bytes32 resultHash,
        uint256 payout,
        uint256 fee
    );
    event Refunded(uint256 indexed taskId, address indexed poster, uint256 amount, address triggeredBy);
    event Cancelled(uint256 indexed taskId, address indexed poster, uint256 amount);
    event TokenCapSet(address indexed token, uint256 cap);
    event FeeSet(uint16 feeBps);
    event FeeRecipientSet(address indexed recipient);
    event GuardianSet(address indexed guardian);
    event Paused(address indexed by);
    event Unpaused(address indexed by);

    // ----------------------------------------------------------------- errors

    error ZeroAddress();
    error IsPaused();
    error NotAuthorized();
    error TokenNotAllowed();
    error BadReward();
    error BadDeadline();
    error BadTerms();
    error TransferMismatch();
    error NotOpen();
    error DeadlinePassed();
    error BadCommitment();
    error DuplicateCommitment();
    error TooManyCommits();
    error UnknownCommitment();
    error SettleWindowClosed();
    error NotActiveArbiter();
    error TooEarly();
    error NotPoster();
    error HasCommits();
    error FeeTooHigh();

    // ------------------------------------------------------------ constructor

    constructor(address owner_, address guardian_, IArbiterRegistry registry_, address feeRecipient_, uint16 feeBps_)
        Ownable(owner_)
        EIP712("Proofyr TaskEscrow", "1")
    {
        if (address(registry_) == address(0)) revert ZeroAddress();
        registry = registry_;
        _setGuardian(guardian_);
        _setFeeRecipient(feeRecipient_);
        _setFee(feeBps_);
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    // ------------------------------------------------------------- task flow

    /// @notice Lock `reward` of `token` as a bounty. `termsHash` commits to the full task terms.
    function createTask(address token, uint256 reward, uint64 deadline, bytes32 termsHash)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 taskId)
    {
        uint256 cap = maxReward[token];
        if (cap == 0) revert TokenNotAllowed();
        if (reward == 0 || reward > cap) revert BadReward();
        if (deadline < block.timestamp + MIN_DURATION || deadline > block.timestamp + MAX_DURATION) {
            revert BadDeadline();
        }
        if (termsHash == bytes32(0)) revert BadTerms();

        // Measure what actually arrived: rejects fee-on-transfer and other non-standard tokens.
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), reward);
        if (IERC20(token).balanceOf(address(this)) - before != reward) revert TransferMismatch();

        taskId = nextTaskId++;
        _tasks[taskId] = Task({
            poster: msg.sender,
            deadline: deadline,
            feeBps: feeBps,
            status: Status.Open,
            token: token,
            commitCount: 0,
            reward: reward,
            termsHash: termsHash,
            winner: address(0)
        });
        emit TaskCreated(taskId, msg.sender, token, reward, deadline, termsHash, feeBps);
    }

    /// @notice Publicly timestamp a sealed solution before the deadline.
    /// @param commitment keccak256(abi.encode(taskId, worker, solutionHash, salt)), checked by the arbiter.
    ///        The solution itself is only ever sent encrypted to the arbiter enclave.
    function commit(uint256 taskId, bytes32 commitment) external whenNotPaused {
        Task storage t = _tasks[taskId];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp >= t.deadline) revert DeadlinePassed();
        if (commitment == bytes32(0)) revert BadCommitment();

        bytes32 key = _commitKey(msg.sender, commitment);
        if (commitTime[taskId][key] != 0) revert DuplicateCommitment();
        if (commitsBy[taskId][msg.sender] >= MAX_COMMITS_PER_WORKER) revert TooManyCommits();

        commitTime[taskId][key] = uint64(block.timestamp);
        commitsBy[taskId][msg.sender] += 1;
        t.commitCount += 1;
        emit Committed(taskId, msg.sender, commitment);
    }

    /// @notice Pay the winner using an Award signed by an active TEE arbiter. Callable by anyone.
    function settle(uint256 taskId, address worker, bytes32 commitment, bytes32 resultHash, bytes calldata signature)
        external
        nonReentrant
    {
        Task storage t = _tasks[taskId];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp > uint256(t.deadline) + SETTLE_GRACE) revert SettleWindowClosed();
        // commit() only accepts commits before the deadline, so existence implies on-time.
        if (commitTime[taskId][_commitKey(worker, commitment)] == 0) revert UnknownCommitment();

        address arbiter = ECDSA.recover(hashAward(taskId, worker, commitment, resultHash), signature);
        if (!registry.isActive(arbiter)) revert NotActiveArbiter();

        // Effects before interactions.
        t.status = Status.Paid;
        t.winner = worker;
        uint256 fee = (t.reward * t.feeBps) / 10_000;
        uint256 payout = t.reward - fee;

        IERC20 token = IERC20(t.token);
        token.safeTransfer(worker, payout);
        if (fee != 0) token.safeTransfer(feeRecipient, fee);
        emit Awarded(taskId, worker, arbiter, commitment, resultHash, payout, fee);
    }

    /// @notice Return the reward to the poster once the settle window has closed without a winner.
    ///         Permissionless and never pausable: funds can always get out.
    function refund(uint256 taskId) external nonReentrant {
        Task storage t = _tasks[taskId];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp <= uint256(t.deadline) + SETTLE_GRACE) revert TooEarly();

        t.status = Status.Refunded;
        IERC20(t.token).safeTransfer(t.poster, t.reward);
        emit Refunded(taskId, t.poster, t.reward, msg.sender);
    }

    /// @notice The poster can withdraw the bounty while nobody has committed yet.
    function cancel(uint256 taskId) external nonReentrant {
        Task storage t = _tasks[taskId];
        if (msg.sender != t.poster) revert NotPoster();
        if (t.status != Status.Open) revert NotOpen();
        if (t.commitCount != 0) revert HasCommits();

        t.status = Status.Cancelled;
        IERC20(t.token).safeTransfer(t.poster, t.reward);
        emit Cancelled(taskId, t.poster, t.reward);
    }

    // ------------------------------------------------------------------ views

    /// @notice EIP-712 digest the arbiter signs. Exposed so off-chain code and the arbiter use the same hash.
    function hashAward(uint256 taskId, address worker, bytes32 commitment, bytes32 resultHash)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(AWARD_TYPEHASH, taskId, _tasks[taskId].termsHash, worker, commitment, resultHash))
        );
    }

    function getTask(uint256 taskId) external view returns (Task memory) {
        return _tasks[taskId];
    }

    function hasCommitted(uint256 taskId, address worker, bytes32 commitment) external view returns (bool) {
        return commitTime[taskId][_commitKey(worker, commitment)] != 0;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ------------------------------------------------------------------ admin
    // The owner is intended to be a TimelockController behind a multisig.
    // None of these functions can move funds that belong to existing tasks.

    function setTokenCap(address token, uint256 cap) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        maxReward[token] = cap;
        emit TokenCapSet(token, cap);
    }

    /// @notice Applies to tasks created afterwards only (each task snapshots its fee).
    function setFee(uint16 feeBps_) external onlyOwner {
        _setFee(feeBps_);
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        _setFeeRecipient(recipient);
    }

    function setGuardian(address guardian_) external onlyOwner {
        _setGuardian(guardian_);
    }

    /// @notice Stop new tasks and new commits. Settling, refunding and cancelling keep working.
    function pause() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAuthorized();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    // --------------------------------------------------------------- internal

    function _commitKey(address worker, bytes32 commitment) private pure returns (bytes32) {
        return keccak256(abi.encode(worker, commitment));
    }

    function _setFee(uint16 feeBps_) private {
        if (feeBps_ > HARD_MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function _setFeeRecipient(address recipient) private {
        if (recipient == address(0)) revert ZeroAddress();
        feeRecipient = recipient;
        emit FeeRecipientSet(recipient);
    }

    function _setGuardian(address guardian_) private {
        if (guardian_ == address(0)) revert ZeroAddress();
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }
}
