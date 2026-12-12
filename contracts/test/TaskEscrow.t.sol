// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ArbiterRegistry} from "../src/ArbiterRegistry.sol";
import {TaskEscrow, IArbiterRegistry} from "../src/TaskEscrow.sol";
import {MockUSDC, FeeOnTransferToken} from "./mocks/MockTokens.sol";

contract TaskEscrowTest is Test {
    ArbiterRegistry reg;
    TaskEscrow escrow;
    MockUSDC usdc;

    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address treasury = makeAddr("treasury");
    address poster = makeAddr("poster");
    address worker = makeAddr("worker");
    address attacker = makeAddr("attacker");

    uint256 arbiterPk = 0xA11CE;
    address arbiter;

    uint256 constant CAP = 50e6; // 50 USDC pilot cap
    uint256 constant REWARD = 20e6;
    uint16 constant FEE_BPS = 500; // 5%
    bytes32 constant TERMS = keccak256("terms: fix bug, tests public+hidden");
    bytes32 constant RESULT = keccak256("result: all tests passed");

    function setUp() public {
        arbiter = vm.addr(arbiterPk);
        reg = new ArbiterRegistry(owner, guardian);
        escrow = new TaskEscrow(owner, guardian, IArbiterRegistry(address(reg)), treasury, FEE_BPS);
        usdc = new MockUSDC();

        vm.startPrank(owner);
        escrow.setTokenCap(address(usdc), CAP);
        reg.proposeArbiter(arbiter, keccak256("compose"), "https://example/attestation");
        vm.stopPrank();
        vm.warp(block.timestamp + reg.ACTIVATION_DELAY());

        usdc.mint(poster, 1_000e6);
        vm.prank(poster);
        usdc.approve(address(escrow), type(uint256).max);
    }

    // ---------------------------------------------------------------- helpers

    function _create() internal returns (uint256 id, uint64 deadline) {
        deadline = uint64(block.timestamp + 1 days);
        vm.prank(poster);
        id = escrow.createTask(address(usdc), REWARD, deadline, TERMS);
    }

    function _commitment(uint256 id, address w) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, w, keccak256("solution"), bytes32("salt")));
    }

    function _commit(uint256 id, address w) internal returns (bytes32 c) {
        c = _commitment(id, w);
        vm.prank(w);
        escrow.commit(id, c);
    }

    function _sign(uint256 pk, TaskEscrow e, uint256 id, address w, bytes32 c) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, e.hashAward(id, w, c, RESULT));
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------- create

    function test_createLocksFunds() public {
        (uint256 id,) = _create();
        assertEq(usdc.balanceOf(address(escrow)), REWARD);
        TaskEscrow.Task memory t = escrow.getTask(id);
        assertEq(t.poster, poster);
        assertEq(uint8(t.status), uint8(TaskEscrow.Status.Open));
        assertEq(t.feeBps, FEE_BPS);
    }

    function test_createRejectsUnlistedToken() public {
        MockUSDC other = new MockUSDC();
        vm.prank(poster);
        vm.expectRevert(TaskEscrow.TokenNotAllowed.selector);
        escrow.createTask(address(other), REWARD, uint64(block.timestamp + 1 days), TERMS);
    }

    function test_createRejectsOverCapAndZero() public {
        vm.startPrank(poster);
        vm.expectRevert(TaskEscrow.BadReward.selector);
        escrow.createTask(address(usdc), CAP + 1, uint64(block.timestamp + 1 days), TERMS);
        vm.expectRevert(TaskEscrow.BadReward.selector);
        escrow.createTask(address(usdc), 0, uint64(block.timestamp + 1 days), TERMS);
        vm.stopPrank();
    }

    function test_createRejectsBadDeadlineAndTerms() public {
        vm.startPrank(poster);
        vm.expectRevert(TaskEscrow.BadDeadline.selector);
        escrow.createTask(address(usdc), REWARD, uint64(block.timestamp + 10 minutes), TERMS);
        vm.expectRevert(TaskEscrow.BadDeadline.selector);
        escrow.createTask(address(usdc), REWARD, uint64(block.timestamp + 31 days), TERMS);
        vm.expectRevert(TaskEscrow.BadTerms.selector);
        escrow.createTask(address(usdc), REWARD, uint64(block.timestamp + 1 days), bytes32(0));
        vm.stopPrank();
    }

    function test_createRejectsFeeOnTransferToken() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        vm.prank(owner);
        escrow.setTokenCap(address(fot), CAP);
        fot.mint(poster, 100e6);
        vm.startPrank(poster);
        fot.approve(address(escrow), type(uint256).max);
        vm.expectRevert(TaskEscrow.TransferMismatch.selector);
        escrow.createTask(address(fot), REWARD, uint64(block.timestamp + 1 days), TERMS);
        vm.stopPrank();
    }

    // ------------------------------------------------------------- commit

    function test_commitRecordsAndLimitsPerWorker() public {
        (uint256 id,) = _create();
        for (uint256 i; i < escrow.MAX_COMMITS_PER_WORKER(); i++) {
            vm.prank(worker);
            escrow.commit(id, keccak256(abi.encode(i)));
        }
        vm.prank(worker);
        vm.expectRevert(TaskEscrow.TooManyCommits.selector);
        escrow.commit(id, keccak256("one more"));
    }

    function test_commitAfterDeadlineReverts() public {
        (uint256 id, uint64 deadline) = _create();
        vm.warp(deadline);
        vm.prank(worker);
        vm.expectRevert(TaskEscrow.DeadlinePassed.selector);
        escrow.commit(id, _commitment(id, worker));
    }

    function test_duplicateCommitReverts() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        vm.prank(worker);
        vm.expectRevert(TaskEscrow.DuplicateCommitment.selector);
        escrow.commit(id, c);
    }

    /// Copying someone's commitment hash must not block them, and must not let the copier win.
    function test_copiedCommitmentCannotBlockOrSteal() public {
        (uint256 id,) = _create();
        bytes32 c = _commitment(id, worker);

        vm.prank(attacker); // front-runs with the same bytes
        escrow.commit(id, c);
        vm.prank(worker); // the real worker can still commit
        escrow.commit(id, c);

        // An award for the worker pays the worker, never the attacker.
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);
        escrow.settle(id, worker, c, RESULT, sig);
        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(usdc.balanceOf(worker), REWARD - (REWARD * FEE_BPS) / 10_000);
    }

    // ------------------------------------------------------------- settle

    function test_settlePaysWinnerAndFee() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);

        vm.prank(makeAddr("relayer")); // anyone can submit the signed award
        escrow.settle(id, worker, c, RESULT, sig);

        uint256 fee = (REWARD * FEE_BPS) / 10_000;
        assertEq(usdc.balanceOf(worker), REWARD - fee);
        assertEq(usdc.balanceOf(treasury), fee);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        TaskEscrow.Task memory t = escrow.getTask(id);
        assertEq(uint8(t.status), uint8(TaskEscrow.Status.Paid));
        assertEq(t.winner, worker);
    }

    function test_settleReplayReverts() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);
        escrow.settle(id, worker, c, RESULT, sig);
        vm.expectRevert(TaskEscrow.NotOpen.selector);
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_signatureFromAnotherEscrowIsRejected() public {
        TaskEscrow other = new TaskEscrow(owner, guardian, IArbiterRegistry(address(reg)), treasury, FEE_BPS);
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sigForOther = _sign(arbiterPk, other, id, worker, c);
        vm.expectRevert(TaskEscrow.NotActiveArbiter.selector); // recovers a different, unregistered address
        escrow.settle(id, worker, c, RESULT, sigForOther);
    }

    function test_settleRejectsTamperedFields() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        _commit(id, attacker);
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);

        // Same signature, different worker / result: recovers a random address.
        bytes32 ca = _commitment(id, attacker);
        vm.expectRevert(TaskEscrow.NotActiveArbiter.selector);
        escrow.settle(id, attacker, ca, RESULT, sig);
        vm.expectRevert(TaskEscrow.NotActiveArbiter.selector);
        escrow.settle(id, worker, c, keccak256("other result"), sig);
    }

    function test_settleRejectsUnknownCommitment() public {
        (uint256 id,) = _create();
        bytes32 c = _commitment(id, worker); // never committed
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);
        vm.expectRevert(TaskEscrow.UnknownCommitment.selector);
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_settleRejectsNonArbiterSigner() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(0xBAD, escrow, id, worker, c);
        vm.expectRevert(TaskEscrow.NotActiveArbiter.selector);
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_settleRejectsPendingArbiter() public {
        uint256 newPk = 0xB0B;
        vm.prank(owner);
        reg.proposeArbiter(vm.addr(newPk), keccak256("compose-v2"), "");
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(newPk, escrow, id, worker, c);
        vm.expectRevert(TaskEscrow.NotActiveArbiter.selector);
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_settleRejectsRevokedArbiter() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);
        vm.prank(guardian);
        reg.revokeArbiter(arbiter);
        vm.expectRevert(TaskEscrow.NotActiveArbiter.selector);
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_settleWorksWithinGraceButNotAfter() public {
        (uint256 id, uint64 deadline) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);

        vm.warp(uint256(deadline) + escrow.SETTLE_GRACE() + 1);
        vm.expectRevert(TaskEscrow.SettleWindowClosed.selector);
        escrow.settle(id, worker, c, RESULT, sig);

        vm.warp(uint256(deadline) + escrow.SETTLE_GRACE());
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_malformedSignatureReverts() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        vm.expectRevert();
        escrow.settle(id, worker, c, RESULT, hex"1234");
    }

    // ------------------------------------------------------ refund / cancel

    function test_refundOnlyAfterGraceAndByAnyone() public {
        (uint256 id, uint64 deadline) = _create();
        _commit(id, worker);

        vm.warp(uint256(deadline) + escrow.SETTLE_GRACE());
        vm.expectRevert(TaskEscrow.TooEarly.selector);
        escrow.refund(id);

        vm.warp(uint256(deadline) + escrow.SETTLE_GRACE() + 1);
        uint256 before = usdc.balanceOf(poster);
        vm.prank(makeAddr("anyone"));
        escrow.refund(id);
        assertEq(usdc.balanceOf(poster), before + REWARD);

        vm.expectRevert(TaskEscrow.NotOpen.selector);
        escrow.refund(id);
    }

    function test_noSettleAfterRefund() public {
        (uint256 id, uint64 deadline) = _create();
        bytes32 c = _commit(id, worker);
        bytes memory sig = _sign(arbiterPk, escrow, id, worker, c);
        vm.warp(uint256(deadline) + escrow.SETTLE_GRACE() + 1);
        escrow.refund(id);
        vm.expectRevert(TaskEscrow.NotOpen.selector);
        escrow.settle(id, worker, c, RESULT, sig);
    }

    function test_cancelOnlyByPosterAndBeforeCommits() public {
        (uint256 id,) = _create();
        vm.prank(attacker);
        vm.expectRevert(TaskEscrow.NotPoster.selector);
        escrow.cancel(id);

        _commit(id, worker);
        vm.prank(poster);
        vm.expectRevert(TaskEscrow.HasCommits.selector);
        escrow.cancel(id);

        (uint256 id2,) = _create();
        uint256 before = usdc.balanceOf(poster);
        vm.prank(poster);
        escrow.cancel(id2);
        assertEq(usdc.balanceOf(poster), before + REWARD);
    }

    // --------------------------------------------------------------- pause

    function test_pauseBlocksNewWorkButNeverExits() public {
        (uint256 id,) = _create();
        bytes32 c = _commit(id, worker);
        (uint256 id2,) = _create();

        vm.prank(guardian);
        escrow.pause();

        vm.prank(poster);
        vm.expectRevert(TaskEscrow.IsPaused.selector);
        escrow.createTask(address(usdc), REWARD, uint64(block.timestamp + 1 days), TERMS);
        vm.prank(attacker);
        vm.expectRevert(TaskEscrow.IsPaused.selector);
        escrow.commit(id, keccak256("x"));

        // settle, cancel and refund still work while paused
        escrow.settle(id, worker, c, RESULT, _sign(arbiterPk, escrow, id, worker, c));
        vm.prank(poster);
        escrow.cancel(id2);
    }

    function test_refundWorksWhilePaused() public {
        (uint256 id, uint64 deadline) = _create();
        _commit(id, worker);
        vm.prank(guardian);
        escrow.pause();
        vm.warp(uint256(deadline) + escrow.SETTLE_GRACE() + 1);
        escrow.refund(id);
        assertEq(uint8(escrow.getTask(id).status), uint8(TaskEscrow.Status.Refunded));
    }

    function test_onlyOwnerUnpauses_strangerCannotPause() public {
        vm.prank(attacker);
        vm.expectRevert(TaskEscrow.NotAuthorized.selector);
        escrow.pause();

        vm.prank(guardian);
        escrow.pause();
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        escrow.unpause();
    }

    // --------------------------------------------------------------- admin

    function test_feeIsCappedAndSnapshotted() public {
        vm.prank(owner);
        vm.expectRevert(TaskEscrow.FeeTooHigh.selector);
        escrow.setFee(1_001);

        (uint256 id,) = _create(); // created at 5%
        vm.prank(owner);
        escrow.setFee(1_000); // raise to 10% later

        bytes32 c = _commit(id, worker);
        escrow.settle(id, worker, c, RESULT, _sign(arbiterPk, escrow, id, worker, c));
        assertEq(usdc.balanceOf(treasury), (REWARD * FEE_BPS) / 10_000); // still 5%
    }

    function test_adminCannotTouchTaskFunds() public {
        _create();
        // The owner has no function to move escrowed tokens; lowering the cap does not affect open tasks.
        vm.prank(owner);
        escrow.setTokenCap(address(usdc), 0);
        assertEq(usdc.balanceOf(address(escrow)), REWARD);
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_payoutPlusFeeEqualsReward(uint256 reward, uint16 fee) public {
        reward = bound(reward, 1, CAP);
        fee = uint16(bound(fee, 0, escrow.HARD_MAX_FEE_BPS()));
        vm.prank(owner);
        escrow.setFee(fee);

        vm.prank(poster);
        uint256 id = escrow.createTask(address(usdc), reward, uint64(block.timestamp + 1 days), TERMS);
        bytes32 c = _commit(id, worker);
        escrow.settle(id, worker, c, RESULT, _sign(arbiterPk, escrow, id, worker, c));

        assertEq(usdc.balanceOf(worker) + usdc.balanceOf(treasury), reward);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }
}
