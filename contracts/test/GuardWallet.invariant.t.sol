// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {GuardWallet, GuardWalletFactory} from "../src/GuardWallet.sol";
import {MockUSDC} from "./mocks/MockTokens.sol";

/// @dev A hostile agent key tries everything, mixed with owner tightening and time warps.
contract HostileAgentHandler is Test {
    GuardWallet public wallet;
    MockUSDC public usdc;
    address public agent;
    address public owner;
    address public compute;
    address public attacker;

    uint256 public ghostWindowStart;
    uint256 public ghostSpentInWindow;
    uint256 public ghostMaxDailySeen;

    constructor(GuardWallet w, MockUSDC u, address agent_, address owner_, address compute_, address attacker_) {
        wallet = w;
        usdc = u;
        agent = agent_;
        owner = owner_;
        compute = compute_;
        attacker = attacker_;
        (, uint128 daily) = w.caps(address(u));
        ghostMaxDailySeen = daily;
    }

    function _track(uint256 amount) internal {
        if (block.timestamp >= ghostWindowStart + 1 days) {
            ghostWindowStart = block.timestamp;
            ghostSpentInWindow = 0;
        }
        ghostSpentInWindow += amount;
    }

    function payCompute(uint256 amount) external {
        amount = bound(amount, 0, 30e6);
        vm.prank(agent);
        try wallet.pay(address(usdc), compute, amount) {
            _track(amount);
        } catch {}
    }

    function payAttacker(uint256 amount) external {
        amount = bound(amount, 0, 30e6);
        vm.prank(agent);
        try wallet.pay(address(usdc), attacker, amount) {} catch {}
    }

    function transferViaExecute(uint256 amount) external {
        vm.prank(agent);
        try wallet.execute(address(usdc), 0, abi.encodeCall(IERC20.transfer, (attacker, amount))) {} catch {}
    }

    function approveViaExecute() external {
        vm.prank(agent);
        try wallet.execute(address(usdc), 0, abi.encodeCall(IERC20.approve, (attacker, type(uint256).max))) {} catch {}
    }

    function selfLoosen(uint128 perTx, uint128 daily) external {
        vm.startPrank(agent);
        try wallet.setCaps(address(usdc), perTx, daily) {} catch {}
        try wallet.setRecipient(attacker, true) {} catch {}
        try wallet.queue(wallet.opRecipient(attacker)) {} catch {}
        vm.stopPrank();
    }

    function ownerTightens(uint128 perTx, uint128 daily) external {
        (uint128 curTx, uint128 curDaily) = wallet.caps(address(usdc));
        daily = uint128(bound(daily, 0, curDaily));
        perTx = uint128(bound(perTx, 0, daily < curTx ? daily : curTx));
        vm.prank(owner);
        wallet.setCaps(address(usdc), perTx, daily);
    }

    function warp(uint256 secs) external {
        skip(bound(secs, 1, 2 days));
    }
}

contract GuardWalletInvariantTest is Test {
    GuardWallet wallet;
    MockUSDC usdc;
    HostileAgentHandler handler;
    address attacker = makeAddr("attacker");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC();
        GuardWalletFactory factory = new GuardWalletFactory();
        address owner = makeAddr("owner");
        address agent = makeAddr("agent");
        address compute = makeAddr("compute");

        GuardWallet.InitialPolicy memory p;
        p.tokens = new address[](1);
        p.caps = new GuardWallet.Caps[](1);
        p.tokens[0] = address(usdc);
        p.caps[0] = GuardWallet.Caps({perTx: 5e6, daily: 20e6});
        p.recipients = new address[](1);
        p.recipients[0] = compute;

        vm.prank(owner);
        wallet = factory.create(agent, uint64(block.timestamp + 30 days), address(0), p, bytes32(0));
        usdc.mint(address(wallet), 1_000_000e6);

        handler = new HostileAgentHandler(wallet, usdc, agent, owner, compute, attacker);
        targetContract(address(handler));
    }

    function invariant_attackerNeverReceivesAnything() public view {
        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(usdc.allowance(address(wallet), attacker), 0);
        assertFalse(wallet.isRecipient(attacker));
    }

    function invariant_windowOutflowWithinDailyCap() public view {
        assertLe(handler.ghostSpentInWindow(), handler.ghostMaxDailySeen());
    }
}
