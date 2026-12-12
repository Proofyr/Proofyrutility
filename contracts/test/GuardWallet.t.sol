// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {GuardWallet, GuardWalletFactory} from "../src/GuardWallet.sol";
import {ArbiterRegistry} from "../src/ArbiterRegistry.sol";
import {TaskEscrow, IArbiterRegistry} from "../src/TaskEscrow.sol";
import {MockUSDC} from "./mocks/MockTokens.sol";

contract GuardWalletTest is Test {
    GuardWalletFactory factory;
    GuardWallet wallet;
    MockUSDC usdc;
    TaskEscrow escrow;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address guardian = makeAddr("guardian");
    address compute = makeAddr("computeProvider");
    address attacker = makeAddr("attacker");

    uint128 constant PER_TX = 5e6;
    uint128 constant DAILY = 20e6;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC();
        ArbiterRegistry registry = new ArbiterRegistry(address(this), address(this));
        escrow = new TaskEscrow(address(this), address(this), IArbiterRegistry(address(registry)), address(this), 500);
        factory = new GuardWalletFactory();

        GuardWallet.InitialPolicy memory p;
        p.tokens = new address[](2);
        p.caps = new GuardWallet.Caps[](2);
        p.tokens[0] = address(usdc);
        p.caps[0] = GuardWallet.Caps({perTx: PER_TX, daily: DAILY});
        p.tokens[1] = address(0);
        p.caps[1] = GuardWallet.Caps({perTx: 0.1 ether, daily: 0.5 ether});
        p.recipients = new address[](1);
        p.recipients[0] = compute;
        p.calls = new GuardWallet.CallPermission[](1);
        p.calls[0] = GuardWallet.CallPermission({target: address(escrow), selector: TaskEscrow.commit.selector});

        vm.prank(owner);
        wallet = factory.create(agent, uint64(block.timestamp + 7 days), guardian, p, bytes32("w1"));

        usdc.mint(address(wallet), 1_000e6);
        vm.deal(address(wallet), 10 ether);
    }

    // ------------------------------------------------------------ factory

    function test_factoryMakesCallerOwner() public view {
        assertEq(wallet.owner(), owner);
        assertTrue(factory.isGuardWallet(address(wallet)));
        assertFalse(factory.isGuardWallet(attacker));
        assertEq(wallet.agent(), agent);
        assertTrue(wallet.isCappedToken(address(usdc)));
    }

    function test_sameSaltDifferentCallersDoNotCollide() public {
        GuardWallet.InitialPolicy memory p;
        vm.prank(attacker);
        GuardWallet w2 = factory.create(agent, uint64(block.timestamp + 1 days), address(0), p, bytes32("w1"));
        assertEq(w2.owner(), attacker);
        assertTrue(address(w2) != address(wallet));
    }

    // ------------------------------------------------------------ happy path

    function test_agentPaysWhitelistedWithinCaps() public {
        vm.prank(agent);
        wallet.pay(address(usdc), compute, 3e6);
        assertEq(usdc.balanceOf(compute), 3e6);
        assertEq(wallet.remainingToday(address(usdc)), DAILY - 3e6);

        vm.prank(agent);
        wallet.pay(address(0), compute, 0.1 ether);
        assertEq(compute.balance, 0.1 ether);
    }

    function test_walletEarnsAsWorker() public {
        // the wallet commits to a task as the worker, so rewards land in the wallet, not the agent key
        usdc.mint(address(this), 100e6);
        escrow.setTokenCap(address(usdc), 100e6);
        usdc.approve(address(escrow), 100e6);
        uint256 id = escrow.createTask(address(usdc), 10e6, uint64(block.timestamp + 1 days), keccak256("t"));

        vm.prank(agent);
        wallet.execute(address(escrow), 0, abi.encodeCall(TaskEscrow.commit, (id, keccak256("c"))));
        assertTrue(escrow.hasCommitted(id, address(wallet), keccak256("c")));
    }

    // ------------------------------------------------------------ prompt injection: the agent turns hostile

    function test_injection_cannotPayAttacker() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.Refused.selector, GuardWallet.Gate.NotRecipient));
        wallet.pay(address(usdc), attacker, 1e6);
    }

    function test_injection_cannotTransferTokenViaExecute() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.ForbiddenTarget.selector, address(usdc)));
        wallet.execute(address(usdc), 0, abi.encodeCall(IERC20.transfer, (attacker, 1e6)));
    }

    function test_injection_cannotApproveViaExecute() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.ForbiddenTarget.selector, address(usdc)));
        wallet.execute(address(usdc), 0, abi.encodeCall(IERC20.approve, (attacker, type(uint256).max)));
    }

    function test_injection_cannotCallUnlistedFunction() public {
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(GuardWallet.CallNotAllowed.selector, address(escrow), TaskEscrow.cancel.selector)
        );
        wallet.execute(address(escrow), 0, abi.encodeCall(TaskEscrow.cancel, (1)));
    }

    function test_injection_cannotSendNativeToAttackerViaExecute() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.CallNotAllowed.selector, attacker, bytes4(0)));
        wallet.execute(attacker, 1 ether, "");
    }

    function test_injection_cannotCallWalletItself() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.ForbiddenTarget.selector, address(wallet)));
        wallet.execute(address(wallet), 0, abi.encodeCall(GuardWallet.withdraw, (address(usdc), 1)));
    }

    function test_injection_cannotTouchOwnerFunctions() public {
        bytes32 op = wallet.opRecipient(attacker);
        vm.startPrank(agent);
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.withdraw(address(usdc), 1);
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.setRecipient(attacker, true);
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.setCaps(address(usdc), type(uint128).max, type(uint128).max);
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.queue(op);
        vm.expectRevert(GuardWallet.NotOwnerOrGuardian.selector);
        wallet.freeze();
        vm.stopPrank();
    }

    function test_injection_whitelistedTokenTargetStaysBlockedAfterCapsZeroed() public {
        // even if the owner later whitelists usdc.transfer and zeroes its caps, a capped token is never callable
        bytes32 op = wallet.opCall(address(usdc), IERC20.transfer.selector);
        vm.prank(owner);
        wallet.queue(op);
        skip(wallet.LOOSEN_DELAY());
        vm.startPrank(owner);
        wallet.setCall(address(usdc), IERC20.transfer.selector, true);
        wallet.setCaps(address(usdc), 0, 0);
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.ForbiddenTarget.selector, address(usdc)));
        wallet.execute(address(usdc), 0, abi.encodeCall(IERC20.transfer, (compute, 1)));
    }

    // ------------------------------------------------------------ caps

    function test_perTxCap() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.Refused.selector, GuardWallet.Gate.OverTxCap));
        wallet.pay(address(usdc), compute, PER_TX + 1);
    }

    function test_dailyCapAndWindowReset() public {
        vm.startPrank(agent);
        for (uint256 i; i < 4; ++i) {
            wallet.pay(address(usdc), compute, PER_TX);
        }
        assertEq(wallet.remainingToday(address(usdc)), 0);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.Refused.selector, GuardWallet.Gate.OverDailyCap));
        wallet.pay(address(usdc), compute, 1);
        skip(1 days);
        wallet.pay(address(usdc), compute, PER_TX);
        vm.stopPrank();
        assertEq(usdc.balanceOf(compute), 5 * PER_TX);
    }

    function test_executeValueCountsAgainstNativeCaps() public {
        bytes32 op = wallet.opCall(compute, bytes4(0xdeadbeef));
        vm.prank(owner);
        wallet.queue(op);
        skip(wallet.LOOSEN_DELAY());
        vm.prank(owner);
        wallet.setCall(compute, bytes4(0xdeadbeef), true);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.Refused.selector, GuardWallet.Gate.OverTxCap));
        wallet.execute(compute, 0.2 ether, hex"deadbeef");
    }

    function test_uncappedTokenCannotBePaid() public {
        MockUSDC other = new MockUSDC();
        other.mint(address(wallet), 100e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.Refused.selector, GuardWallet.Gate.OverTxCap));
        wallet.pay(address(other), compute, 1);
    }

    function test_checkSimulatesEveryGate() public {
        assertEq(uint8(wallet.check(address(usdc), compute, 1e6)), uint8(GuardWallet.Gate.Ok));
        assertEq(uint8(wallet.check(address(usdc), attacker, 1e6)), uint8(GuardWallet.Gate.NotRecipient));
        assertEq(uint8(wallet.check(address(usdc), compute, PER_TX + 1)), uint8(GuardWallet.Gate.OverTxCap));
        vm.prank(owner);
        wallet.withdraw(address(usdc), 1_000e6);
        assertEq(uint8(wallet.check(address(usdc), compute, 1e6)), uint8(GuardWallet.Gate.InsufficientBalance));
        vm.prank(guardian);
        wallet.freeze();
        assertEq(uint8(wallet.check(address(usdc), compute, 1e6)), uint8(GuardWallet.Gate.Frozen));
    }

    // ------------------------------------------------------------ session key

    function test_expiredAgentKeyIsDead() public {
        skip(7 days + 1);
        assertEq(uint8(wallet.check(address(usdc), compute, 1e6)), uint8(GuardWallet.Gate.AgentExpired));
        vm.prank(agent);
        vm.expectRevert(GuardWallet.AgentExpired.selector);
        wallet.pay(address(usdc), compute, 1e6);
    }

    function test_rotateAndRevokeAgent() public {
        address agent2 = makeAddr("agent2");
        vm.prank(owner);
        wallet.setAgent(agent2, uint64(block.timestamp + 1 days));
        vm.prank(agent);
        vm.expectRevert(GuardWallet.NotAgent.selector);
        wallet.pay(address(usdc), compute, 1e6);
        vm.prank(agent2);
        wallet.pay(address(usdc), compute, 1e6);

        vm.prank(owner);
        wallet.setAgent(address(0), 0);
        vm.prank(agent2);
        vm.expectRevert(GuardWallet.NotAgent.selector);
        wallet.pay(address(usdc), compute, 1e6);
    }

    function test_badSessionsRejected() public {
        vm.startPrank(owner);
        vm.expectRevert(GuardWallet.BadSession.selector);
        wallet.setAgent(agent, uint64(block.timestamp + 31 days));
        vm.expectRevert(GuardWallet.BadSession.selector);
        wallet.setAgent(agent, uint64(block.timestamp));
        vm.expectRevert(GuardWallet.BadSession.selector);
        wallet.setAgent(owner, uint64(block.timestamp + 1 days));
        vm.stopPrank();
    }

    // ------------------------------------------------------------ freeze

    function test_freezeBlocksAgentButNotOwnerWithdraw() public {
        vm.prank(guardian);
        wallet.freeze();
        vm.prank(agent);
        vm.expectRevert(GuardWallet.IsFrozen.selector);
        wallet.pay(address(usdc), compute, 1e6);
        vm.prank(agent);
        vm.expectRevert(GuardWallet.IsFrozen.selector);
        wallet.execute(address(escrow), 0, abi.encodeCall(TaskEscrow.commit, (1, keccak256("c"))));

        vm.prank(owner);
        wallet.withdraw(address(usdc), 1_000e6);
        assertEq(usdc.balanceOf(owner), 1_000e6);
        vm.prank(owner);
        wallet.withdraw(address(0), 10 ether);
        assertEq(owner.balance, 10 ether);
    }

    function test_unfreezeNeedsTimelockBoundToThisFreeze() public {
        // an unfreeze queued for an earlier freeze cannot be reused
        vm.prank(owner);
        wallet.freeze();
        bytes32 oldOp = wallet.opUnfreeze();
        vm.prank(owner);
        wallet.queue(oldOp);
        skip(wallet.LOOSEN_DELAY());
        vm.prank(owner);
        wallet.unfreeze();
        assertFalse(wallet.frozen());

        vm.prank(guardian);
        wallet.freeze();
        bytes32 newOp = wallet.opUnfreeze();
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.NotQueued.selector, newOp));
        wallet.unfreeze();
        assertTrue(newOp != oldOp);
    }

    function test_guardianCanOnlyFreezeAndCancel() public {
        vm.startPrank(guardian);
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.withdraw(address(usdc), 1);
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.unfreeze();
        vm.expectRevert(GuardWallet.NotOwner.selector);
        wallet.setAgent(attacker, uint64(block.timestamp + 1 days));
        vm.stopPrank();
    }

    // ------------------------------------------------------------ ratchet

    function test_tighteningIsInstant() public {
        vm.startPrank(owner);
        wallet.setCaps(address(usdc), 1e6, 2e6);
        wallet.setRecipient(compute, false);
        wallet.setCall(address(escrow), TaskEscrow.commit.selector, false);
        vm.stopPrank();
        (uint128 perTx, uint128 daily) = wallet.caps(address(usdc));
        assertEq(perTx, 1e6);
        assertEq(daily, 2e6);
        assertFalse(wallet.isRecipient(compute));
    }

    function test_looseningNeedsQueueAndDelay() public {
        bytes32 addOp = wallet.opRecipient(attacker);
        bytes32 op = wallet.opCaps(address(usdc), PER_TX, DAILY * 2);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.NotQueued.selector, addOp));
        wallet.setRecipient(attacker, true);

        vm.expectRevert(abi.encodeWithSelector(GuardWallet.NotQueued.selector, op));
        wallet.setCaps(address(usdc), PER_TX, DAILY * 2);

        wallet.queue(op);
        uint64 readyAt = wallet.queued(op);
        skip(wallet.LOOSEN_DELAY() - 1);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.NotReady.selector, op, readyAt));
        wallet.setCaps(address(usdc), PER_TX, DAILY * 2);
        skip(1);
        wallet.setCaps(address(usdc), PER_TX, DAILY * 2);
        // single use
        assertEq(wallet.queued(op), 0);
        vm.stopPrank();
    }

    function test_mixedChangeCountsAsLoosening() public {
        // lowering perTx but raising daily is still a loosening
        bytes32 op = wallet.opCaps(address(usdc), 1e6, DAILY + 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.NotQueued.selector, op));
        wallet.setCaps(address(usdc), 1e6, DAILY + 1);
    }

    function test_queuedOpExpires() public {
        bytes32 op = wallet.opRecipient(makeAddr("x"));
        vm.prank(owner);
        wallet.queue(op);
        skip(wallet.LOOSEN_DELAY() + wallet.QUEUE_EXPIRY() + 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.QueueExpired.selector, op));
        wallet.setRecipient(makeAddr("x"), true);
    }

    function test_guardianCancelsStolenOwnerLoosening() public {
        bytes32 op = wallet.opRecipient(attacker);
        vm.prank(owner); // owner key phished
        wallet.queue(op);
        vm.prank(guardian);
        wallet.cancel(op);
        skip(wallet.LOOSEN_DELAY());
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(GuardWallet.NotQueued.selector, op));
        wallet.setRecipient(attacker, true);
    }

    function test_capsMustBeConsistent() public {
        vm.prank(owner);
        vm.expectRevert(GuardWallet.BadCaps.selector);
        wallet.setCaps(address(usdc), 2e6, 1e6);
    }

    // ------------------------------------------------------------ fuzz

    /// @dev Whatever the hostile agent tries in one window, outflow never exceeds the daily cap and never
    ///      reaches a non-whitelisted address.
    function testFuzz_agentOutflowBounded(uint256[8] calldata amounts, uint8[8] calldata who) public {
        uint256 before = usdc.balanceOf(address(wallet));
        for (uint256 i; i < 8; ++i) {
            address to = who[i] % 2 == 0 ? compute : attacker;
            uint256 amt = bound(amounts[i], 0, 50e6);
            vm.prank(agent);
            try wallet.pay(address(usdc), to, amt) {} catch {}
        }
        assertEq(usdc.balanceOf(attacker), 0);
        assertLe(before - usdc.balanceOf(address(wallet)), DAILY);
    }
}
