// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title GuardWallet
/// @notice A firewalled wallet for one AI agent. The agent holds a short-lived session key and can only
///         (a) pay whitelisted recipients within per-transaction and per-day caps, and
///         (b) call explicitly whitelisted (contract, function) pairs, such as TaskEscrow.commit.
///         Only the owner can withdraw, and only to the owner's own address.
/// @dev Rule changes follow a ratchet: tightening is instant, loosening waits LOOSEN_DELAY and is visible
///      on-chain the whole time (Queued events), so a phished or stolen owner signature cannot silently
///      open the wallet. Deliberately absent, because each would let an agent key bypass the caps:
///      - no ERC-1271 isValidSignature (an agent-signed USDC permit would skip every gate);
///      - no token approvals by the agent;
///      - no arbitrary owner call (a phished owner could be tricked into draining to an attacker);
///      - no owner transfer.
///      Worst case with a stolen agent key: the remaining cap of the current window, paid only to
///      recipients the owner already approved. The owner or guardian can freeze instantly.
contract GuardWallet is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- constants

    uint64 public constant LOOSEN_DELAY = 48 hours;
    /// @notice A queued loosening must be applied within this long after it becomes ready.
    uint64 public constant QUEUE_EXPIRY = 7 days;
    uint64 public constant MAX_SESSION = 30 days;
    uint64 public constant WINDOW = 1 days;
    /// @notice Caps for the native coin (HYPE) are stored under this key.
    address public constant NATIVE = address(0);

    bytes32 private constant OP_CAPS = keccak256("GuardWallet.caps");
    bytes32 private constant OP_RECIPIENT = keccak256("GuardWallet.recipient");
    bytes32 private constant OP_CALL = keccak256("GuardWallet.call");
    bytes32 private constant OP_UNFREEZE = keccak256("GuardWallet.unfreeze");

    // ---------------------------------------------------------------- types

    struct Caps {
        uint128 perTx;
        uint128 daily;
    }

    struct Spend {
        uint64 windowStart;
        uint192 spent;
    }

    struct CallPermission {
        address target;
        bytes4 selector;
    }

    struct InitialPolicy {
        address[] tokens;
        Caps[] caps;
        address[] recipients;
        CallPermission[] calls;
    }

    /// @notice Why a payment would be refused; returned by `check` so an agent can simulate first.
    enum Gate {
        Ok,
        Frozen,
        AgentExpired,
        NotRecipient,
        OverTxCap,
        OverDailyCap,
        InsufficientBalance
    }

    // ---------------------------------------------------------------- storage

    address public immutable owner;
    address public agent;
    uint64 public agentValidUntil;
    address public guardian;
    bool public frozen;
    uint64 public freezeNonce;

    mapping(address token => Caps) public caps;
    mapping(address token => Spend) public spend;
    /// @notice Set once caps are ever configured for a token and never cleared: such a token can never
    ///         be the target of `execute`, so the agent cannot reach `transfer`/`approve` around the caps.
    mapping(address token => bool) public isCappedToken;
    mapping(address recipient => bool) public isRecipient;
    mapping(address target => mapping(bytes4 selector => bool)) public isCallAllowed;
    /// @notice op id => time from which the queued loosening may be applied (0 = not queued).
    mapping(bytes32 op => uint64 readyAt) public queued;

    // ---------------------------------------------------------------- events

    event AgentSet(address indexed agent, uint64 validUntil);
    event GuardianSet(address indexed guardian);
    event Frozen(address indexed by, uint64 freezeNonce);
    event Unfrozen(uint64 freezeNonce);
    event CapsSet(address indexed token, uint128 perTx, uint128 daily);
    event RecipientSet(address indexed recipient, bool allowed);
    event CallSet(address indexed target, bytes4 indexed selector, bool allowed);
    event Queued(bytes32 indexed op, uint64 readyAt);
    event QueueCancelled(bytes32 indexed op);
    event Paid(address indexed token, address indexed to, uint256 amount);
    event Executed(address indexed target, bytes4 indexed selector, uint256 value);
    event Withdrawn(address indexed token, uint256 amount);

    // ---------------------------------------------------------------- errors

    error NotOwner();
    error NotAgent();
    error NotOwnerOrGuardian();
    error IsFrozen();
    error NotFrozen();
    error AgentExpired();
    error BadSession();
    error BadCaps();
    error ZeroAddress();
    error Refused(Gate gate);
    error CallNotAllowed(address target, bytes4 selector);
    error ForbiddenTarget(address target);
    error NotQueued(bytes32 op);
    error NotReady(bytes32 op, uint64 readyAt);
    error QueueExpired(bytes32 op);
    error AlreadyQueued(bytes32 op);
    error LengthMismatch();
    error NativeTransferFailed();
    error CallFailed(bytes returnData);

    // ---------------------------------------------------------------- modifiers

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyLiveAgent() {
        if (msg.sender != agent) revert NotAgent();
        if (block.timestamp > agentValidUntil) revert AgentExpired();
        if (frozen) revert IsFrozen();
        _;
    }

    // ---------------------------------------------------------------- setup

    /// @dev Deployed by GuardWalletFactory, which passes `msg.sender` as `owner_`. The initial policy is
    ///      applied without timelock because the owner is the one creating the wallet.
    constructor(
        address owner_,
        address agent_,
        uint64 agentValidUntil_,
        address guardian_,
        InitialPolicy memory policy
    ) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        _setAgent(agent_, agentValidUntil_);
        // slither-disable-next-line missing-zero-check (guardian is optional; zero means none)
        guardian = guardian_;
        emit GuardianSet(guardian_);

        if (policy.tokens.length != policy.caps.length) revert LengthMismatch();
        for (uint256 i; i < policy.tokens.length; ++i) {
            _applyCaps(policy.tokens[i], policy.caps[i].perTx, policy.caps[i].daily);
        }
        for (uint256 i; i < policy.recipients.length; ++i) {
            _applyRecipient(policy.recipients[i], true);
        }
        for (uint256 i; i < policy.calls.length; ++i) {
            _applyCall(policy.calls[i].target, policy.calls[i].selector, true);
        }
    }

    receive() external payable {}

    // ---------------------------------------------------------------- agent actions

    /// @notice Pay a whitelisted recipient in `token` (NATIVE for HYPE), within the caps.
    function pay(address token, address to, uint256 amount) external nonReentrant onlyLiveAgent {
        Gate gate = _gate(token, to, amount);
        if (gate != Gate.Ok) revert Refused(gate);
        _recordSpend(token, amount);
        emit Paid(token, to, amount);
        if (token == NATIVE) {
            // slither-disable-next-line missing-zero-check,low-level-calls (to is whitelisted and never zero)
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    /// @notice Call a whitelisted (target, function). Any native value counts against the NATIVE caps.
    function execute(address target, uint256 value, bytes calldata data)
        external
        nonReentrant
        onlyLiveAgent
        returns (bytes memory result)
    {
        if (target == address(this) || isCappedToken[target]) revert ForbiddenTarget(target);
        if (data.length < 4) revert CallNotAllowed(target, bytes4(0));
        bytes4 selector = bytes4(data[:4]);
        if (!isCallAllowed[target][selector]) revert CallNotAllowed(target, selector);
        if (value != 0) {
            Gate gate = _capGate(NATIVE, value);
            if (gate != Gate.Ok) revert Refused(gate);
            _recordSpend(NATIVE, value);
        }
        emit Executed(target, selector, value);
        bool ok;
        // slither-disable-next-line low-level-calls (whitelisted target + selector; the purpose of execute)
        (ok, result) = target.call{value: value}(data);
        if (!ok) revert CallFailed(result);
    }

    // ---------------------------------------------------------------- simulation

    /// @notice Which gate, if any, would refuse `pay(token, to, amount)` right now (agent-key checks
    ///         included). Lets an agent or UI show "would fail: over daily cap" before signing.
    function check(address token, address to, uint256 amount) external view returns (Gate) {
        if (frozen) return Gate.Frozen;
        if (block.timestamp > agentValidUntil) return Gate.AgentExpired;
        return _gate(token, to, amount);
    }

    /// @notice Amount still spendable in `token` in the current window.
    function remainingToday(address token) public view returns (uint256) {
        Caps memory c = caps[token];
        Spend memory s = spend[token];
        uint256 spent = block.timestamp >= uint256(s.windowStart) + WINDOW ? 0 : s.spent;
        return spent >= c.daily ? 0 : c.daily - spent;
    }

    // ---------------------------------------------------------------- owner: always instant

    /// @notice Withdraw to the owner. Works even while frozen; the destination is fixed.
    function withdraw(address token, uint256 amount) external nonReentrant onlyOwner {
        emit Withdrawn(token, amount);
        if (token == NATIVE) {
            // slither-disable-next-line low-level-calls (native withdraw to the fixed owner)
            (bool ok,) = owner.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(owner, amount);
        }
    }

    /// @notice Rotate or revoke (agent_ = address(0)) the session key. The new key is still bound by every
    ///         cap and whitelist, so rotation needs no timelock.
    function setAgent(address agent_, uint64 validUntil) external onlyOwner {
        _setAgent(agent_, validUntil);
    }

    /// @notice The guardian (e.g. a monitoring service or a second device) can only freeze.
    function setGuardian(address guardian_) external onlyOwner {
        // slither-disable-next-line missing-zero-check (guardian is optional; zero removes it)
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function freeze() external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        if (frozen) return;
        frozen = true;
        ++freezeNonce;
        emit Frozen(msg.sender, freezeNonce);
    }

    // ---------------------------------------------------------------- owner: ratchet

    /// @notice Lower caps instantly; raising either cap needs a queued op (see opCaps).
    function setCaps(address token, uint128 perTx, uint128 daily) external onlyOwner {
        Caps memory c = caps[token];
        if (perTx > c.perTx || daily > c.daily) _consume(opCaps(token, perTx, daily));
        _applyCaps(token, perTx, daily);
    }

    /// @notice Removing a recipient is instant; adding one needs a queued op.
    function setRecipient(address recipient, bool allowed) external onlyOwner {
        if (allowed && !isRecipient[recipient]) _consume(opRecipient(recipient));
        _applyRecipient(recipient, allowed);
    }

    /// @notice Removing a call permission is instant; adding one needs a queued op.
    function setCall(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (allowed && !isCallAllowed[target][selector]) _consume(opCall(target, selector));
        _applyCall(target, selector, allowed);
    }

    /// @notice Unfreezing always needs a queued op, bound to the current freeze.
    function unfreeze() external onlyOwner {
        if (!frozen) revert NotFrozen();
        _consume(opUnfreeze());
        frozen = false;
        emit Unfrozen(freezeNonce);
    }

    function queue(bytes32 op) external onlyOwner {
        if (queued[op] != 0) revert AlreadyQueued(op);
        uint64 readyAt = uint64(block.timestamp) + LOOSEN_DELAY;
        queued[op] = readyAt;
        emit Queued(op, readyAt);
    }

    /// @notice Cancel a queued loosening. The guardian may cancel too, as a brake on a stolen owner key.
    function cancel(bytes32 op) external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        // slither-disable-next-line incorrect-equality (0 is the "not queued" sentinel, not a balance)
        if (queued[op] == 0) revert NotQueued(op);
        delete queued[op];
        emit QueueCancelled(op);
    }

    // ---------------------------------------------------------------- op ids

    function opCaps(address token, uint128 perTx, uint128 daily) public pure returns (bytes32) {
        return keccak256(abi.encode(OP_CAPS, token, perTx, daily));
    }

    function opRecipient(address recipient) public pure returns (bytes32) {
        return keccak256(abi.encode(OP_RECIPIENT, recipient));
    }

    function opCall(address target, bytes4 selector) public pure returns (bytes32) {
        return keccak256(abi.encode(OP_CALL, target, selector));
    }

    function opUnfreeze() public view returns (bytes32) {
        return keccak256(abi.encode(OP_UNFREEZE, freezeNonce));
    }

    // ---------------------------------------------------------------- internals

    function _gate(address token, address to, uint256 amount) internal view returns (Gate) {
        if (!isRecipient[to]) return Gate.NotRecipient;
        Gate g = _capGate(token, amount);
        if (g != Gate.Ok) return g;
        uint256 bal = token == NATIVE ? address(this).balance : IERC20(token).balanceOf(address(this));
        if (bal < amount) return Gate.InsufficientBalance;
        return Gate.Ok;
    }

    function _capGate(address token, uint256 amount) internal view returns (Gate) {
        if (amount > caps[token].perTx) return Gate.OverTxCap;
        if (amount > remainingToday(token)) return Gate.OverDailyCap;
        return Gate.Ok;
    }

    function _recordSpend(address token, uint256 amount) internal {
        Spend storage s = spend[token];
        if (block.timestamp >= uint256(s.windowStart) + WINDOW) {
            s.windowStart = uint64(block.timestamp);
            s.spent = 0;
        }
        // amount <= daily <= type(uint128).max, so this cannot overflow uint192
        // forge-lint: disable-next-line(unsafe-typecast)
        s.spent += uint192(amount);
    }

    function _consume(bytes32 op) internal {
        uint64 readyAt = queued[op];
        // slither-disable-next-line incorrect-equality (0 is the "not queued" sentinel, not a balance)
        if (readyAt == 0) revert NotQueued(op);
        if (block.timestamp < readyAt) revert NotReady(op, readyAt);
        if (block.timestamp > uint256(readyAt) + QUEUE_EXPIRY) revert QueueExpired(op);
        delete queued[op];
    }

    function _setAgent(address agent_, uint64 validUntil) internal {
        if (agent_ == address(0)) {
            validUntil = 0;
        } else if (agent_ == owner || validUntil <= block.timestamp || validUntil > block.timestamp + MAX_SESSION) {
            revert BadSession();
        }
        agent = agent_;
        agentValidUntil = validUntil;
        emit AgentSet(agent_, validUntil);
    }

    function _applyCaps(address token, uint128 perTx, uint128 daily) internal {
        if (perTx > daily) revert BadCaps();
        if (token != NATIVE) isCappedToken[token] = true;
        caps[token] = Caps({perTx: perTx, daily: daily});
        emit CapsSet(token, perTx, daily);
    }

    function _applyRecipient(address recipient, bool allowed) internal {
        if (recipient == address(0) || recipient == address(this)) revert ZeroAddress();
        isRecipient[recipient] = allowed;
        emit RecipientSet(recipient, allowed);
    }

    function _applyCall(address target, bytes4 selector, bool allowed) internal {
        if (target == address(0) || target == address(this)) revert ZeroAddress();
        isCallAllowed[target][selector] = allowed;
        emit CallSet(target, selector, allowed);
    }
}

/// @title GuardWalletFactory
/// @notice Deploys GuardWallets. The caller is always the owner, so nobody can create a wallet for
///         someone else with a hostile starting policy. `isGuardWallet` lets the API and UI confirm
///         that an agent's wallet runs this exact code.
contract GuardWalletFactory {
    mapping(address wallet => bool) public isGuardWallet;

    event WalletCreated(address indexed wallet, address indexed owner, address indexed agent);

    function create(
        address agent,
        uint64 agentValidUntil,
        address guardian,
        GuardWallet.InitialPolicy calldata policy,
        bytes32 salt
    ) external returns (GuardWallet wallet) {
        wallet = new GuardWallet{salt: keccak256(abi.encode(msg.sender, salt))}(
            msg.sender, agent, agentValidUntil, guardian, policy
        );
        isGuardWallet[address(wallet)] = true;
        emit WalletCreated(address(wallet), msg.sender, agent);
    }
}
