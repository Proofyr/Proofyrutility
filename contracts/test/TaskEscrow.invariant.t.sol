// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ArbiterRegistry} from "../src/ArbiterRegistry.sol";
import {TaskEscrow, IArbiterRegistry} from "../src/TaskEscrow.sol";
import {MockUSDC} from "./mocks/MockTokens.sol";

/// @dev Drives random sequences of create / commit / settle / refund / cancel / time warps.
contract EscrowHandler is Test {
    TaskEscrow public escrow;
    MockUSDC public usdc;
    uint256 internal arbiterPk;
    address[] internal actors;

    uint256[] public taskIds;
    mapping(uint256 => bytes32[]) internal commitsOf;
    mapping(uint256 => address[]) internal committersOf;

    uint256 public ghostOpenRewards;
    uint256 public ghostPaidOut; // to workers + fees
    uint256 public ghostReturned; // refunds + cancels

    constructor(TaskEscrow escrow_, MockUSDC usdc_, uint256 arbiterPk_) {
        escrow = escrow_;
        usdc = usdc_;
        arbiterPk = arbiterPk_;
        for (uint256 i; i < 4; i++) {
            address a = makeAddr(string(abi.encodePacked("actor", vm.toString(i))));
            actors.push(a);
            usdc.mint(a, 10_000e6);
            vm.prank(a);
            usdc.approve(address(escrow), type(uint256).max);
        }
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _task(uint256 seed) internal view returns (uint256) {
        return taskIds[seed % taskIds.length];
    }

    function create(uint256 actorSeed, uint256 reward, uint256 duration) external {
        reward = bound(reward, 1, escrow.maxReward(address(usdc)));
        duration = bound(duration, escrow.MIN_DURATION(), escrow.MAX_DURATION());
        vm.prank(_actor(actorSeed));
        uint256 id = escrow.createTask(address(usdc), reward, uint64(block.timestamp + duration), keccak256("t"));
        taskIds.push(id);
        ghostOpenRewards += reward;
    }

    function commit(uint256 taskSeed, uint256 actorSeed, bytes32 c) external {
        if (taskIds.length == 0 || c == bytes32(0)) return;
        uint256 id = _task(taskSeed);
        address w = _actor(actorSeed);
        vm.prank(w);
        try escrow.commit(id, c) {
            commitsOf[id].push(c);
            committersOf[id].push(w);
        } catch {}
    }

    function settle(uint256 taskSeed, uint256 commitSeed) external {
        if (taskIds.length == 0) return;
        uint256 id = _task(taskSeed);
        if (commitsOf[id].length == 0) return;
        uint256 k = commitSeed % commitsOf[id].length;
        address w = committersOf[id][k];
        bytes32 c = commitsOf[id][k];
        uint256 reward = escrow.getTask(id).reward;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(arbiterPk, escrow.hashAward(id, w, c, keccak256("ok")));
        try escrow.settle(id, w, c, keccak256("ok"), abi.encodePacked(r, s, v)) {
            ghostOpenRewards -= reward;
            ghostPaidOut += reward;
        } catch {}
    }

    function refund(uint256 taskSeed) external {
        if (taskIds.length == 0) return;
        uint256 id = _task(taskSeed);
        uint256 reward = escrow.getTask(id).reward;
        try escrow.refund(id) {
            ghostOpenRewards -= reward;
            ghostReturned += reward;
        } catch {}
    }

    function cancel(uint256 taskSeed) external {
        if (taskIds.length == 0) return;
        uint256 id = _task(taskSeed);
        TaskEscrow.Task memory t = escrow.getTask(id);
        vm.prank(t.poster);
        try escrow.cancel(id) {
            ghostOpenRewards -= t.reward;
            ghostReturned += t.reward;
        } catch {}
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 3 days));
    }
}

contract TaskEscrowInvariantTest is Test {
    TaskEscrow escrow;
    MockUSDC usdc;
    EscrowHandler handler;

    function setUp() public {
        address owner = makeAddr("owner");
        uint256 arbiterPk = 0xA11CE;
        ArbiterRegistry reg = new ArbiterRegistry(owner, makeAddr("guardian"));
        escrow = new TaskEscrow(owner, makeAddr("guardian"), IArbiterRegistry(address(reg)), makeAddr("treasury"), 500);
        usdc = new MockUSDC();
        vm.startPrank(owner);
        escrow.setTokenCap(address(usdc), 50e6);
        reg.proposeArbiter(vm.addr(arbiterPk), keccak256("compose"), "");
        vm.stopPrank();
        vm.warp(block.timestamp + reg.ACTIVATION_DELAY());

        handler = new EscrowHandler(escrow, usdc, arbiterPk);
        targetContract(address(handler));
    }

    /// The escrow always holds exactly the rewards of open tasks: no leak, no stuck dust.
    function invariant_balanceEqualsOpenRewards() public view {
        assertEq(usdc.balanceOf(address(escrow)), handler.ghostOpenRewards());
    }
}
