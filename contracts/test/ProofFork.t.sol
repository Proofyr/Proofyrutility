// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TaskEscrow} from "../src/TaskEscrow.sol";
import {BuybackBurner} from "../src/BuybackBurner.sol";
import {FreeTaskPool} from "../src/FreeTaskPool.sol";

/// @notice Runs the pool and the burner against the live $PROOF token on an Elysium fork.
///         Skipped unless ELYSIUM_RPC is set, e.g.
///         ELYSIUM_RPC=https://rpc.elysium.kinetiq.xyz forge test --match-contract ProofForkTest
contract ProofForkTest is Test {
    IERC20 constant PROOF = IERC20(0x483ABb9cf2aD4fE4FF166cB682F7AD3Fe537F654);
    TaskEscrow constant ESCROW = TaskEscrow(0x397347Be169CC719C86F52398573DFfbD5bA7914);
    IERC20 constant USDC_PLACEHOLDER = IERC20(address(0xC0C0));
    /// @dev The Uniswap v4 PoolManager holds the pool's $PROOF; on the local fork it only hands tokens to the test.
    address constant SOURCE = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1;

    address safe = makeAddr("safe");
    address holder = makeAddr("holder");
    bool forked;

    function setUp() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        forked = true;
    }

    function _fund(address to, uint256 amount) internal returns (uint256 got) {
        uint256 before = PROOF.balanceOf(to);
        vm.prank(SOURCE);
        PROOF.transfer(to, amount);
        got = PROOF.balanceOf(to) - before;
    }

    function test_fork_lockAndUnlockRealProof() public {
        if (!forked) vm.skip(true);
        FreeTaskPool pool = new FreeTaskPool(
            safe,
            address(0),
            address(0),
            ESCROW,
            USDC_PLACEHOLDER,
            PROOF,
            FreeTaskPool.Params({
                minLock: 50_000e18, lockPeriod: 7 days, maxReward: 10e6, cooldown: 7 days, epochBudget: 50e6
            })
        );
        uint256 got = _fund(holder, 100_000e18);
        emit log_named_uint("received by holder", got);
        assertGt(got, 0);

        vm.startPrank(holder);
        PROOF.approve(address(pool), got);
        pool.lock(got);
        uint256 recorded = pool.locked(holder);
        emit log_named_uint("recorded as locked", recorded);
        assertEq(PROOF.balanceOf(address(pool)), recorded, "pool holds exactly what it recorded");

        pool.unlock(recorded);
        vm.stopPrank();
        emit log_named_uint("holder after unlock", PROOF.balanceOf(holder));
        assertEq(pool.locked(holder), 0);
        assertEq(PROOF.balanceOf(address(pool)), 0, "nothing stuck in the pool");

        pool.claimTokenRewards(); // must never revert
        (bool ok, bytes memory r) =
            address(PROOF).staticcall(abi.encodeWithSignature("isExcluded(address)", address(pool)));
        if (ok && r.length == 32) {
            emit log_named_uint("pool excluded from holder rewards (1 = yes)", abi.decode(r, (uint256)));
        }
    }

    function test_fork_burnerBurnsRealProof() public {
        if (!forked) vm.skip(true);
        BuybackBurner burner = new BuybackBurner(safe, address(0), address(0), PROOF, 0, 1 hours);
        uint256 got = _fund(address(burner), 10_000e18);
        uint256 supply = PROOF.totalSupply();
        uint256 dead = PROOF.balanceOf(burner.DEAD());

        burner.burnAll();

        uint256 supplyDrop = supply - PROOF.totalSupply();
        uint256 deadGain = PROOF.balanceOf(burner.DEAD()) - dead;
        emit log_named_uint("supply burned", supplyDrop);
        emit log_named_uint("sent to dead", deadGain);
        assertEq(PROOF.balanceOf(address(burner)), 0, "nothing left behind");
        assertEq(burner.totalBurned(), supplyDrop + deadGain, "counted what really left");
        assertGt(supplyDrop, 0, "the real token lets a contract burn");
        assertEq(supplyDrop, got);
    }
}
