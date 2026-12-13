// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArbiterRegistry} from "../src/ArbiterRegistry.sol";
import {TaskEscrow, IArbiterRegistry} from "../src/TaskEscrow.sol";
import {FeeRouter} from "../src/FeeRouter.sol";
import {BuybackBurner, ISwapAdapter} from "../src/BuybackBurner.sol";
import {FreeTaskPool} from "../src/FreeTaskPool.sol";
import {MockUSDC} from "./mocks/MockTokens.sol";
import {
    MockProof,
    MockProofNoBurn,
    MockProofHalfBurn,
    MockProofTaxed,
    MockAdapter,
    ThiefAdapter
} from "./mocks/MockProof.sol";

contract EconomyTest is Test {
    ArbiterRegistry reg;
    TaskEscrow escrow;
    MockUSDC usdc;
    MockProof proof;
    FeeRouter router;
    BuybackBurner burner;
    FreeTaskPool pool;

    address safe = makeAddr("safe");
    address guardian = makeAddr("guardian");
    address treasury = makeAddr("treasury");
    address executor = makeAddr("executor");
    address holder = makeAddr("holder");
    address holder2 = makeAddr("holder2");
    address worker = makeAddr("worker");
    address poster = makeAddr("poster");
    address anyone = makeAddr("anyone");
    address holder3 = makeAddr("holder3");

    uint256 arbiterPk = 0xA11CE;
    address arbiter;
    uint256 curatorPk = 0xC0FFEE;
    address curator;

    bytes32 constant TERMS = keccak256("terms");
    bytes32 constant RESULT = keccak256("result");
    uint256 constant MIN_LOCK = 50_000e18;

    function _split(uint16 t, uint16 p, uint16 b) internal view returns (FeeRouter.Split memory) {
        return FeeRouter.Split({
            treasury: treasury, pool: address(pool), buyback: address(burner), treasuryBps: t, poolBps: p, buybackBps: b
        });
    }

    function _params() internal pure returns (FreeTaskPool.Params memory) {
        return FreeTaskPool.Params({
            minLock: MIN_LOCK, lockPeriod: 7 days, maxReward: 10e6, cooldown: 7 days, epochBudget: 20e6
        });
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        arbiter = vm.addr(arbiterPk);
        curator = vm.addr(curatorPk);
        reg = new ArbiterRegistry(safe, guardian);
        usdc = new MockUSDC();
        proof = new MockProof();
        escrow = new TaskEscrow(safe, guardian, IArbiterRegistry(address(reg)), treasury, 500);
        burner = new BuybackBurner(safe, guardian, executor, IERC20(address(proof)), 100e6, 1 hours);
        pool =
            new FreeTaskPool(safe, guardian, curator, escrow, IERC20(address(usdc)), IERC20(address(proof)), _params());
        router = new FeeRouter(safe, guardian, IERC20(address(usdc)), _split(4_000, 3_500, 2_500));

        vm.startPrank(safe);
        escrow.setTokenCap(address(usdc), 50e6);
        escrow.setFeeRecipient(address(router));
        reg.proposeArbiter(arbiter, keccak256("compose"), "uri");
        vm.stopPrank();
        vm.warp(block.timestamp + reg.ACTIVATION_DELAY());

        usdc.mint(poster, 1_000e6);
        vm.prank(poster);
        usdc.approve(address(escrow), type(uint256).max);
        proof.mint(holder, 1_000_000e18);
        proof.mint(holder2, 1_000_000e18);
        proof.mint(holder3, 1_000_000e18);
        vm.prank(holder);
        proof.approve(address(pool), type(uint256).max);
        vm.prank(holder2);
        proof.approve(address(pool), type(uint256).max);
        vm.prank(holder3);
        proof.approve(address(pool), type(uint256).max);
    }

    // ---------------------------------------------------------------- helpers

    function _settle(address from, uint256 reward) internal returns (uint256 id) {
        uint64 deadline = uint64(block.timestamp + 1 days);
        vm.prank(from);
        id = escrow.createTask(address(usdc), reward, deadline, TERMS);
        bytes32 c = keccak256(abi.encode(id, worker, "sol"));
        vm.prank(worker);
        escrow.commit(id, c);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(arbiterPk, escrow.hashAward(id, worker, c, RESULT));
        escrow.settle(id, worker, c, RESULT, abi.encodePacked(r, s, v));
    }

    function _eligible(address h) internal {
        vm.prank(h);
        pool.lock(MIN_LOCK);
        vm.warp(block.timestamp + 7 days);
    }

    // ============================================================ FeeRouter

    function test_settleFeeIsSplit40_35_25() public {
        _settle(poster, 50e6); // fee 2.5 USDC
        assertEq(usdc.balanceOf(address(router)), 2.5e6);
        vm.prank(anyone); // permissionless
        router.distribute(IERC20(address(usdc)));
        assertEq(usdc.balanceOf(treasury), 1e6);
        assertEq(usdc.balanceOf(address(pool)), 0.875e6);
        assertEq(usdc.balanceOf(address(burner)), 0.625e6);
        assertEq(usdc.balanceOf(address(router)), 0);
    }

    function testFuzz_distributeConservesEverything(uint256 amount) public {
        amount = bound(amount, 1, 1e30);
        usdc.mint(address(router), amount);
        (uint256 t, uint256 p, uint256 b) = router.distribute(IERC20(address(usdc)));
        assertEq(t + p + b, amount);
        assertEq(usdc.balanceOf(address(router)), 0);
        assertLe(p, (amount * 3_500) / 10_000);
        assertLe(b, (amount * 2_500) / 10_000);
    }

    function test_otherTokensGoToTreasuryInFull() public {
        MockUSDC other = new MockUSDC();
        other.mint(address(router), 1_000);
        router.distribute(IERC20(address(other)));
        assertEq(other.balanceOf(treasury), 1_000);
        assertEq(other.balanceOf(address(pool)), 0);
    }

    function test_distributeEmptyReverts() public {
        vm.expectRevert(FeeRouter.NothingToDistribute.selector);
        router.distribute(IERC20(address(usdc)));
    }

    function test_splitChangeWaits48hAndCanBeCancelled() public {
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, anyone));
        router.proposeSplit(_split(5_000, 2_500, 2_500));

        vm.prank(safe);
        router.proposeSplit(_split(5_000, 2_500, 2_500));
        vm.expectRevert(FeeRouter.TooEarly.selector);
        router.executeSplit();
        vm.warp(block.timestamp + 48 hours);
        router.executeSplit(); // anyone executes
        assertEq(router.split().treasuryBps, 5_000);

        vm.prank(safe);
        router.proposeSplit(_split(4_000, 3_500, 2_500));
        vm.prank(guardian);
        router.cancelSplit();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(FeeRouter.NothingPending.selector);
        router.executeSplit();
        vm.prank(anyone);
        vm.expectRevert(FeeRouter.NotAllowed.selector);
        router.cancelSplit();
    }

    function test_badSplitsAreRefused() public {
        vm.startPrank(safe);
        vm.expectRevert(FeeRouter.BadSplit.selector);
        router.proposeSplit(_split(5_001, 2_499, 2_500)); // treasury over the cap
        vm.expectRevert(FeeRouter.BadSplit.selector);
        router.proposeSplit(_split(4_000, 3_500, 2_000)); // does not add up
        FeeRouter.Split memory s = _split(4_000, 3_500, 2_500);
        s.pool = address(0);
        vm.expectRevert(FeeRouter.BadSplit.selector);
        router.proposeSplit(s);
        vm.stopPrank();
    }

    // ========================================================= BuybackBurner

    function _withAdapter(ISwapAdapter a) internal {
        vm.prank(safe);
        burner.proposeAdapter(a);
        vm.warp(block.timestamp + 48 hours);
        burner.executeAdapter();
    }

    function test_buybackBuysAndBurns() public {
        MockAdapter a = new MockAdapter(1e12); // 1 USDC unit -> 1e12 PROOF wei
        _withAdapter(a);
        usdc.mint(address(burner), 10e6);
        uint256 supply = proof.totalSupply();
        vm.prank(executor);
        uint256 got = burner.buyback(IERC20(address(usdc)), 10e6, 10e18);
        assertEq(got, 10e18);
        assertEq(proof.balanceOf(address(burner)), 0);
        assertEq(proof.totalSupply(), supply); // minted by the swap, burned right after
        assertEq(burner.totalBurned(), 10e18);
        assertEq(usdc.allowance(address(burner), address(a)), 0);
    }

    function test_buybackRefusesBadPriceAndStrangers() public {
        MockAdapter a = new MockAdapter(1e12);
        _withAdapter(a);
        usdc.mint(address(burner), 10e6);
        a.setShortBy(1);
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.TooLittleOut.selector, 10e18 - 1, 10e18));
        burner.buyback(IERC20(address(usdc)), 10e6, 10e18);

        vm.prank(anyone);
        vm.expectRevert(BuybackBurner.NotAllowed.selector);
        burner.buyback(IERC20(address(usdc)), 1e6, 1);

        vm.startPrank(executor);
        vm.expectRevert(BuybackBurner.BadAmount.selector);
        burner.buyback(IERC20(address(usdc)), 1e6, 0); // minOut 0 never allowed
        vm.expectRevert(BuybackBurner.BadAmount.selector);
        burner.buyback(IERC20(address(usdc)), 101e6, 1); // over maxPerBuyback
        vm.stopPrank();
    }

    function test_thiefAdapterCannotPassTheOutputCheck() public {
        _withAdapter(new ThiefAdapter());
        usdc.mint(address(burner), 10e6);
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.TooLittleOut.selector, 0, 1));
        burner.buyback(IERC20(address(usdc)), 10e6, 1);
        assertEq(usdc.balanceOf(address(burner)), 10e6); // the whole call reverted
    }

    function test_adapterChangeWaitsAndGuardianCanStopIt() public {
        vm.expectRevert(BuybackBurner.NoAdapter.selector);
        vm.prank(executor);
        burner.buyback(IERC20(address(usdc)), 1, 1);

        MockAdapter m = new MockAdapter(1);
        vm.prank(safe);
        burner.proposeAdapter(m);
        vm.expectRevert(BuybackBurner.TooEarly.selector);
        burner.executeAdapter();
        vm.prank(guardian);
        burner.cancelAdapter();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(BuybackBurner.NothingPending.selector);
        burner.executeAdapter();

        _withAdapter(new MockAdapter(1));
        vm.prank(guardian);
        burner.removeAdapter();
        assertEq(address(burner.adapter()), address(0));
    }

    function test_burnAllFallsBackToDeadWithoutBurn() public {
        MockProofNoBurn nb = new MockProofNoBurn();
        BuybackBurner b2 = new BuybackBurner(safe, guardian, executor, IERC20(address(nb)), 1, 1 hours);
        nb.mint(address(b2), 5e18);
        vm.prank(anyone);
        b2.burnAll();
        assertEq(nb.balanceOf(b2.DEAD()), 5e18);
        assertEq(b2.totalBurned(), 5e18);
    }

    function test_burnAllBurnsDonations() public {
        proof.mint(address(burner), 7e18);
        uint256 supply = proof.totalSupply();
        burner.burnAll();
        assertEq(proof.totalSupply(), supply - 7e18);
    }

    function test_buybacksAreSpacedByMinInterval() public {
        _withAdapter(new MockAdapter(1e12));
        usdc.mint(address(burner), 30e6);
        vm.prank(executor);
        burner.buyback(IERC20(address(usdc)), 10e6, 1);
        uint64 next = uint64(block.timestamp + 1 hours);
        assertEq(burner.nextBuybackAt(), next);

        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.TooSoon.selector, next));
        burner.buyback(IERC20(address(usdc)), 10e6, 1);
        vm.prank(safe); // the owner is bound by it too
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.TooSoon.selector, next));
        burner.buyback(IERC20(address(usdc)), 10e6, 1);

        vm.warp(next);
        vm.prank(executor);
        burner.buyback(IERC20(address(usdc)), 10e6, 1);
        assertEq(burner.totalBurned(), 20e18);

        vm.startPrank(safe);
        vm.expectRevert(BuybackBurner.BadInterval.selector);
        burner.setMinInterval(59 minutes);
        vm.expectRevert(BuybackBurner.BadInterval.selector);
        burner.setMinInterval(31 days);
        burner.setMinInterval(1 days);
        vm.stopPrank();
        vm.prank(executor);
        vm.expectRevert(abi.encodeWithSelector(BuybackBurner.TooSoon.selector, uint64(block.timestamp + 1 days)));
        burner.buyback(IERC20(address(usdc)), 10e6, 1);
    }

    function test_partialBurnIsCountedByWhatLeft() public {
        MockProofHalfBurn hb = new MockProofHalfBurn();
        BuybackBurner b2 = new BuybackBurner(safe, guardian, executor, IERC20(address(hb)), 1, 1 hours);
        hb.mint(address(b2), 10e18);
        uint256 supply = hb.totalSupply();
        b2.burnAll();
        assertEq(hb.totalSupply(), supply - 5e18, "half really burned");
        assertEq(hb.balanceOf(b2.DEAD()), 5e18, "the rest sent to the dead address");
        assertEq(hb.balanceOf(address(b2)), 0);
        assertEq(b2.totalBurned(), 10e18);
    }

    function test_taxedTransferToDeadCountsOnlyWhatArrived() public {
        MockProofTaxed tx_ = new MockProofTaxed();
        BuybackBurner b2 = new BuybackBurner(safe, guardian, executor, IERC20(address(tx_)), 1, 1 hours);
        tx_.mint(address(b2), 100e18);
        b2.burnAll();
        assertEq(tx_.balanceOf(b2.DEAD()), 97e18);
        assertEq(b2.totalBurned(), 97e18);
    }

    function test_staleProposalsExpire() public {
        // FeeRouter
        vm.prank(safe);
        router.proposeSplit(_split(5_000, 2_500, 2_500));
        vm.warp(block.timestamp + 48 hours + 7 days + 1);
        vm.expectRevert(FeeRouter.Expired.selector);
        router.executeSplit();
        // still executable on the last second of the window
        vm.prank(safe);
        router.proposeSplit(_split(5_000, 2_500, 2_500));
        vm.warp(block.timestamp + 48 hours + 7 days);
        router.executeSplit();

        // BuybackBurner
        MockAdapter m = new MockAdapter(1);
        vm.prank(safe);
        burner.proposeAdapter(m);
        vm.warp(block.timestamp + 48 hours + 7 days + 1);
        vm.expectRevert(BuybackBurner.Expired.selector);
        burner.executeAdapter();

        // FreeTaskPool
        FreeTaskPool.Params memory p = _params();
        p.maxReward = 5e6;
        vm.prank(safe);
        pool.proposeParams(p);
        vm.warp(block.timestamp + 48 hours + 7 days + 1);
        vm.expectRevert(FreeTaskPool.Expired.selector);
        pool.executeParams();
    }

    function test_ownershipCannotBeRenounced() public {
        vm.startPrank(safe);
        vm.expectRevert(FeeRouter.CannotRenounce.selector);
        router.renounceOwnership();
        vm.expectRevert(BuybackBurner.CannotRenounce.selector);
        burner.renounceOwnership();
        vm.expectRevert(FreeTaskPool.CannotRenounce.selector);
        pool.renounceOwnership();
        vm.stopPrank();
        assertEq(router.owner(), safe);
        assertEq(burner.owner(), safe);
        assertEq(pool.owner(), safe);
    }

    function test_adapterProposalCannotBeZero() public {
        vm.prank(safe);
        vm.expectRevert(BuybackBurner.NoAdapter.selector);
        burner.proposeAdapter(ISwapAdapter(address(0)));
    }

    // ========================================================== FreeTaskPool

    struct PostArgs {
        uint64 deadline;
        uint64 expiry;
        bytes32 terms;
        bytes sig;
    }

    function _fundPool(uint256 amount) internal {
        usdc.mint(address(pool), amount);
    }

    function _sign(uint256 pk, address h, uint256 reward, uint64 deadline, bytes32 terms, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, pool.approvalDigest(h, reward, deadline, terms, expiry));
        return abi.encodePacked(r, s, v);
    }

    /// @dev Curator-approved arguments for a bounty `h` may post now.
    function _args(address h, uint256 reward) internal view returns (PostArgs memory a) {
        a.deadline = uint64(block.timestamp + 1 days);
        a.expiry = uint64(block.timestamp + 1 hours);
        a.terms = keccak256(abi.encode(h, reward, block.timestamp));
        a.sig = _sign(curatorPk, h, reward, a.deadline, a.terms, a.expiry);
    }

    function _post(address h, uint256 reward) internal returns (uint256 id) {
        PostArgs memory a = _args(h, reward);
        vm.prank(h);
        id = pool.post(reward, a.deadline, a.terms, a.expiry, a.sig);
    }

    function _postReverts(address h, uint256 reward, bytes memory err) internal {
        PostArgs memory a = _args(h, reward);
        vm.prank(h);
        vm.expectRevert(err);
        pool.post(reward, a.deadline, a.terms, a.expiry, a.sig);
    }

    function _win(uint256 id) internal {
        bytes32 c = keccak256(abi.encode(id, worker, "sol"));
        vm.prank(worker);
        escrow.commit(id, c);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(arbiterPk, escrow.hashAward(id, worker, c, RESULT));
        escrow.settle(id, worker, c, RESULT, abi.encodePacked(r, s, v));
    }

    function test_holderPostsAFreeBountyAfterTheLock() public {
        _fundPool(30e6);
        vm.prank(holder);
        pool.lock(MIN_LOCK);

        _postReverts(
            holder, 10e6, abi.encodeWithSelector(FreeTaskPool.Cooldown.selector, uint64(block.timestamp + 7 days))
        );

        vm.warp(block.timestamp + 7 days);
        PostArgs memory a = _args(holder, 10e6);
        vm.prank(holder);
        uint256 id = pool.post(10e6, a.deadline, a.terms, a.expiry, a.sig);
        TaskEscrow.Task memory t = escrow.getTask(id);
        assertEq(t.poster, address(pool), "the pool is the poster");
        assertEq(t.reward, 10e6);
        assertEq(t.termsHash, a.terms, "exactly the approved terms");
        assertEq(pool.postedBy(id), holder);
        assertEq(pool.openBounty(holder), id);
        assertTrue(pool.hasOpenBounty(holder));
        assertEq(usdc.balanceOf(address(pool)), 20e6);
        assertEq(usdc.allowance(address(pool), address(escrow)), 0);
        assertEq(pool.spentInEpoch(pool.currentEpoch()), 10e6);
    }

    function test_rulesOfFreeBounties() public {
        _fundPool(100e6);
        // not enough locked
        vm.prank(holder);
        pool.lock(MIN_LOCK - 1);
        vm.warp(block.timestamp + 8 days);
        _postReverts(holder, 1e6, abi.encodeWithSelector(FreeTaskPool.NotEligible.selector));

        // topping up restarts the clock
        vm.prank(holder);
        pool.lock(1);
        _postReverts(
            holder, 1e6, abi.encodeWithSelector(FreeTaskPool.Cooldown.selector, uint64(block.timestamp + 7 days))
        );
        vm.warp(block.timestamp + 7 days);

        // over the cap
        _postReverts(holder, 10e6 + 1, abi.encodeWithSelector(FreeTaskPool.BadAmount.selector));

        // one per cooldown
        _post(holder, 10e6);
        _postReverts(
            holder, 10e6, abi.encodeWithSelector(FreeTaskPool.Cooldown.selector, uint64(block.timestamp + 7 days))
        );
        vm.warp(block.timestamp + 7 days);
        // the first bounty expired unrefunded: it no longer counts as open
        assertFalse(pool.hasOpenBounty(holder));
        _post(holder, 10e6);
    }

    function test_epochBudgetCapsAllHoldersTogether() public {
        _fundPool(100e6);
        vm.prank(holder);
        pool.lock(MIN_LOCK);
        vm.prank(holder2);
        pool.lock(MIN_LOCK);
        vm.prank(holder3);
        pool.lock(MIN_LOCK);
        // start of an epoch, after every lock has matured
        uint256 start = ((block.timestamp + 7 days) / 7 days + 1) * 7 days;
        vm.warp(start);

        _post(holder, 10e6);
        _post(holder2, 10e6);
        _postReverts(holder3, 1, abi.encodeWithSelector(FreeTaskPool.EpochBudgetUsed.selector));
        assertEq(pool.spentInEpoch(pool.currentEpoch()), 20e6);

        // a cancel returns the money but not the budget
        uint256 id = pool.openBounty(holder);
        vm.prank(holder);
        pool.cancel(id);
        _postReverts(holder3, 1, abi.encodeWithSelector(FreeTaskPool.EpochBudgetUsed.selector));

        vm.warp(start + 7 days);
        _post(holder3, 10e6);
    }

    function test_approvalMustBeTheCuratorsForExactlyTheseTerms() public {
        _fundPool(100e6);
        _eligible(holder);
        _eligible(holder2);
        uint64 dl = uint64(block.timestamp + 1 days);
        uint64 ex = uint64(block.timestamp + 30 days);
        bytes memory good = _sign(curatorPk, holder, 5e6, dl, TERMS, ex);
        bytes memory err = abi.encodeWithSelector(FreeTaskPool.BadApproval.selector);

        vm.startPrank(holder);
        // signed by someone else
        bytes memory forged = _sign(0xBAD, holder, 5e6, dl, TERMS, ex);
        vm.expectRevert(err);
        pool.post(5e6, dl, TERMS, ex, forged);
        // different reward, deadline, terms or expiry than approved
        vm.expectRevert(err);
        pool.post(6e6, dl, TERMS, ex, good);
        vm.expectRevert(err);
        pool.post(5e6, dl + 1, TERMS, ex, good);
        vm.expectRevert(err);
        pool.post(5e6, dl, keccak256("self-solvable"), ex, good);
        vm.expectRevert(err);
        pool.post(5e6, dl, TERMS, ex + 1, good);
        // garbage signature
        vm.expectRevert();
        pool.post(5e6, dl, TERMS, ex, hex"1234");
        vm.stopPrank();

        // another holder cannot use it
        vm.prank(holder2);
        vm.expectRevert(err);
        pool.post(5e6, dl, TERMS, ex, good);

        // the right holder can, once
        vm.prank(holder);
        uint256 id = pool.post(5e6, dl, TERMS, ex, good);
        vm.prank(holder);
        pool.cancel(id);
        vm.warp(block.timestamp + 7 days);
        vm.prank(holder);
        vm.expectRevert(err);
        pool.post(5e6, dl, TERMS, ex, good);
    }

    function test_expiredApprovalAndNoCurator() public {
        _fundPool(100e6);
        _eligible(holder);
        PostArgs memory a = _args(holder, 1e6);
        vm.warp(a.expiry + 1);
        vm.prank(holder);
        vm.expectRevert(FreeTaskPool.BadApproval.selector);
        pool.post(1e6, a.deadline, a.terms, a.expiry, a.sig);

        // with the curator removed nothing can be posted, even with an old approval
        a = _args(holder, 1e6);
        vm.prank(guardian);
        pool.setCurator(address(0));
        vm.prank(holder);
        vm.expectRevert(FreeTaskPool.BadApproval.selector);
        pool.post(1e6, a.deadline, a.terms, a.expiry, a.sig);
    }

    function test_curatorRoles() public {
        address next = makeAddr("next");
        vm.prank(guardian);
        vm.expectRevert(FreeTaskPool.NotAllowed.selector);
        pool.setCurator(next); // the guardian may only remove
        vm.prank(anyone);
        vm.expectRevert(FreeTaskPool.NotAllowed.selector);
        pool.setCurator(address(0));
        vm.prank(safe);
        pool.setCurator(next);
        assertEq(pool.curator(), next);
        vm.prank(guardian);
        pool.setCurator(address(0));
        assertEq(pool.curator(), address(0));
    }

    function test_lockIsFrozenOnlyWhileTheBountyCanBeWon() public {
        _fundPool(100e6);
        _eligible(holder);
        uint256 id = _post(holder, 10e6);

        // the same lock cannot be handed to another wallet to post again
        vm.prank(holder);
        vm.expectRevert(abi.encodeWithSelector(FreeTaskPool.BountyStillOpen.selector, id));
        pool.unlock(MIN_LOCK);
        vm.prank(holder);
        vm.expectRevert(abi.encodeWithSelector(FreeTaskPool.BountyStillOpen.selector, id));
        pool.unlock(1);

        // cancelled: free again
        vm.prank(holder);
        pool.cancel(id);
        vm.prank(holder);
        pool.unlock(1);

        // won: free again
        vm.prank(holder);
        pool.lock(1);
        vm.warp(block.timestamp + 7 days);
        id = _post(holder, 10e6);
        _win(id);
        assertFalse(pool.hasOpenBounty(holder));
        vm.prank(holder);
        pool.unlock(1);

        // nobody won and nobody refunded: free once the settle window closes
        vm.prank(holder);
        pool.lock(1);
        vm.warp(block.timestamp + 7 days);
        id = _post(holder, 10e6);
        bytes32 c = keccak256(abi.encode(id, worker, "late"));
        vm.prank(worker);
        escrow.commit(id, c); // a commit blocks cancel
        vm.prank(holder);
        vm.expectRevert(TaskEscrow.HasCommits.selector);
        pool.cancel(id);
        vm.warp(block.timestamp + 1 days + escrow.SETTLE_GRACE());
        assertTrue(pool.hasOpenBounty(holder), "still settleable on the last second");
        vm.warp(block.timestamp + 1);
        assertFalse(pool.hasOpenBounty(holder));
        vm.prank(holder);
        pool.unlock(MIN_LOCK);
        assertEq(pool.locked(holder), 0);
    }

    function test_poolTooSmallAndPause() public {
        _eligible(holder);
        _postReverts(holder, 1e6, abi.encodeWithSelector(FreeTaskPool.PoolTooSmall.selector));

        _fundPool(10e6);
        vm.prank(guardian);
        pool.setPaused(true);
        _postReverts(holder, 1e6, abi.encodeWithSelector(FreeTaskPool.PoolPaused.selector));
        vm.prank(guardian);
        vm.expectRevert(FreeTaskPool.NotAllowed.selector);
        pool.setPaused(false); // only the owner unpauses
        vm.prank(safe);
        pool.setPaused(false);
        _post(holder, 1e6);
    }

    function test_refundAndCancelReturnToThePoolNotTheHolder() public {
        _fundPool(20e6);
        _eligible(holder);
        uint256 id = _post(holder, 10e6);

        // only the holder who posted can cancel, and the money goes back to the pool
        vm.prank(holder2);
        vm.expectRevert(FreeTaskPool.NotYourBounty.selector);
        pool.cancel(id);
        vm.prank(holder);
        pool.cancel(id);
        assertEq(usdc.balanceOf(address(pool)), 20e6);
        assertEq(usdc.balanceOf(holder), 0);

        // a refund after the deadline also lands in the pool
        _eligible(holder2);
        uint256 id2 = _post(holder2, 10e6);
        vm.warp(block.timestamp + 1 days + escrow.SETTLE_GRACE() + 1);
        vm.prank(anyone);
        escrow.refund(id2);
        assertEq(usdc.balanceOf(address(pool)), 20e6);
    }

    function test_freeBountyCanBeWonAndItsFeeFlowsBack() public {
        _fundPool(10e6);
        _eligible(holder);
        uint256 id = _post(holder, 10e6);
        _win(id);
        assertEq(usdc.balanceOf(worker), 9.5e6);
        router.distribute(IERC20(address(usdc)));
        assertEq(usdc.balanceOf(address(pool)), 0.175e6); // 35% of the 0.5 fee comes back
    }

    function test_unlockAnyTimeAndOnlyYourOwn() public {
        vm.prank(holder);
        pool.lock(MIN_LOCK);
        vm.prank(holder2);
        vm.expectRevert(FreeTaskPool.BadAmount.selector);
        pool.unlock(1);
        vm.prank(holder);
        pool.unlock(MIN_LOCK);
        assertEq(proof.balanceOf(holder), 1_000_000e18);
        assertEq(pool.totalLocked(), 0);
        assertEq(pool.eligibleAt(holder), 0);
    }

    function test_lockCountsWhatArrivesFromATaxedToken() public {
        MockProofTaxed tp = new MockProofTaxed();
        FreeTaskPool p2 =
            new FreeTaskPool(safe, guardian, curator, escrow, IERC20(address(usdc)), IERC20(address(tp)), _params());
        tp.mint(holder, 100e18);
        vm.startPrank(holder);
        tp.approve(address(p2), type(uint256).max);
        p2.lock(100e18);
        assertEq(p2.locked(holder), 97e18);
        p2.unlock(97e18); // can always take out what is recorded
        vm.stopPrank();
        assertEq(tp.balanceOf(address(p2)), 0);
    }

    function test_paramsChangeWaits48hAndIsBounded() public {
        FreeTaskPool.Params memory p = _params();
        p.maxReward = 20e6;
        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, anyone));
        pool.proposeParams(p);
        vm.prank(safe);
        pool.proposeParams(p);
        vm.expectRevert(FreeTaskPool.TooEarly.selector);
        pool.executeParams();
        vm.prank(guardian);
        pool.cancelParams();
        vm.prank(safe);
        pool.proposeParams(p);
        vm.warp(block.timestamp + 48 hours);
        pool.executeParams();
        assertEq(pool.params().maxReward, 20e6);

        vm.startPrank(safe);
        FreeTaskPool.Params memory bad = _params();
        bad.minLock = 0;
        vm.expectRevert(FreeTaskPool.BadParams.selector);
        pool.proposeParams(bad);
        bad = _params();
        bad.epochBudget = bad.maxReward - 1;
        vm.expectRevert(FreeTaskPool.BadParams.selector);
        pool.proposeParams(bad);
        bad = _params();
        bad.lockPeriod = 366 days;
        vm.expectRevert(FreeTaskPool.BadParams.selector);
        pool.proposeParams(bad);
        bad = _params();
        bad.cooldown = 0;
        vm.expectRevert(FreeTaskPool.BadParams.selector);
        pool.proposeParams(bad);
        vm.stopPrank();
    }

    function test_nativeRewardsCanBeSweptOnlyByTheOwner() public {
        vm.deal(anyone, 1 ether);
        vm.prank(anyone);
        (bool ok,) = address(pool).call{value: 1 ether}("");
        assertTrue(ok);
        pool.claimTokenRewards(); // the mock has no claimRewards(): must not revert

        vm.prank(anyone);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, anyone));
        pool.sweepNative(payable(anyone));
        vm.prank(safe);
        pool.sweepNative(payable(treasury));
        assertEq(treasury.balance, 1 ether);
    }

    function testFuzz_poolNeverPaysMoreThanItHasOrTheCap(uint256 funded, uint256 reward) public {
        funded = bound(funded, 0, 100e6);
        reward = bound(reward, 1, 60e6);
        _fundPool(funded);
        _eligible(holder);
        if (reward > 10e6) {
            _postReverts(holder, reward, abi.encodeWithSelector(FreeTaskPool.BadAmount.selector));
        } else if (reward > funded) {
            _postReverts(holder, reward, abi.encodeWithSelector(FreeTaskPool.PoolTooSmall.selector));
        } else {
            _post(holder, reward);
            assertEq(usdc.balanceOf(address(pool)), funded - reward);
        }
    }
}
