// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "openzeppelin/token/ERC20/IERC20.sol";
import {IMorpho, IMorphoOracle, MarketParams, MorphoLib} from "../src/interfaces/IMorpho.sol";
import {Position, Action, SwapCall, Mode} from "../src/Position.sol";
import {PositionFactory} from "../src/PositionFactory.sol";
import {MockBebopRouter, GreedyRouter, LazyRouter} from "./mocks/MockBebopRouter.sol";

/**
 * Real Morpho Blue on a Base fork, mocked swap venue.
 *
 * Deliberately no MockMorpho: forge's fork cache makes this run in well under a second,
 * and a hand-written Morpho mock is exactly the thing we would get subtly wrong.
 */
contract PositionTest is Test {
    IMorpho constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    uint256 constant FORK_BLOCK = 49_078_839;
    uint256 constant WAD = 1e18;

    MarketParams market = MarketParams({
        loanToken: USDC,
        collateralToken: WETH,
        oracle: 0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4,
        irm: 0x46415998764C29aB2a25CbeA6254146D50D22687,
        lltv: 0.86e18
    });

    PositionFactory factory;
    MockBebopRouter router;
    address settlement = makeAddr("settlement"); // second allow-listed target
    address user = makeAddr("user");

    uint256 constant EQUITY = 1_000e6; // 1000 USDC
    uint256 price; // oracle price, 1e36-scaled

    function setUp() public {
        vm.createSelectFork(vm.envOr("RPC_URL", string("https://mainnet.base.org")), FORK_BLOCK);
        router = new MockBebopRouter();
        factory = new PositionFactory(MORPHO, address(router), settlement);
        price = IMorphoOracle(market.oracle).price();

        deal(USDC, user, EQUITY);
        // Fund the venue so it can deliver both directions.
        deal(WETH, address(router), 1_000 ether);
        deal(USDC, address(router), 10_000_000e6);
    }

    // ------------------------------------------------------------------ helpers

    /// USDC in -> WETH out at the oracle price. Mirrors Morpho's own scaling.
    function _wethFor(uint256 usdc) internal view returns (uint256) {
        return (usdc * MorphoLib.ORACLE_PRICE_SCALE) / price;
    }

    function _usdcFor(uint256 weth) internal view returns (uint256) {
        return (weth * price) / MorphoLib.ORACLE_PRICE_SCALE;
    }

    function _swapCall(address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount)
        internal
        view
        returns (SwapCall memory)
    {
        return SwapCall({
            target: address(router),
            approvalTarget: address(router),
            data: abi.encodeCall(MockBebopRouter.swap, (sellToken, buyToken, sellAmount, buyAmount))
        });
    }

    function _openAction(uint256 leverageBps, uint256 minHf) internal view returns (Action memory) {
        uint256 flash = (EQUITY * (leverageBps - 10_000)) / 10_000;
        uint256 sell = EQUITY + flash;
        return Action({
            mode: Mode.OPEN,
            market: market,
            deadline: block.timestamp + 300,
            minHealthFactor: minHf,
            receiver: user,
            equity: EQUITY,
            flash: flash,
            borrowAmount: 0,
            repayShares: 0,
            repayAssets: 0,
            withdrawAmount: 0,
            maxSell: sell,
            minOut: (_wethFor(sell) * 995) / 1000 // 0.5% tolerance
        });
    }

    /// Opens a 3x long and returns the position.
    function _open3x() internal returns (Position p) {
        Action memory a = _openAction(30_000, 1.2e18);
        uint256 sell = a.maxSell;

        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);

        vm.prank(user);
        factory.execute(0, a, _swapCall(USDC, WETH, sell, _wethFor(sell)));
        return Position(predicted);
    }

    function _state(Position p) internal view returns (uint256 collateral, uint256 debt) {
        bytes32 id = MorphoLib.id(market);
        (, uint128 borrowShares, uint128 coll) = MORPHO.position(id, address(p));
        collateral = coll;
        if (borrowShares == 0) return (collateral, 0);
        (,, uint128 tba, uint128 tbs,,) = MORPHO.market(id);
        debt = MorphoLib.toAssetsUp(borrowShares, tba, tbs);
    }

    // ------------------------------------------------------------------ factory

    function test_predictedAddressMatchesDeployed() public {
        address predicted = factory.positionOf(user, 0);
        address deployed = factory.deploy(user, 0);
        assertEq(deployed, predicted, "CREATE2 prediction wrong; Bebop quotes would be unusable");
        assertEq(Position(deployed).owner(), user);
    }

    function test_deployIsIdempotent() public {
        address first = factory.deploy(user, 0);
        assertEq(factory.deploy(user, 0), first);
    }

    function test_indexGivesIndependentPositions() public view {
        assertTrue(factory.positionOf(user, 0) != factory.positionOf(user, 1));
    }

    /// factory.execute derives the salt from msg.sender, so it cannot touch another owner.
    function test_factoryExecuteCannotReachAnotherOwnersPosition() public {
        address attacker = makeAddr("attacker");
        Position victim = _open3x();

        Action memory a = _openAction(30_000, 1.2e18);
        vm.prank(attacker);
        // Reaches the attacker's own (empty) position, which reverts on the equity pull.
        vm.expectRevert();
        factory.execute(0, a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));

        (uint256 coll,) = _state(victim);
        assertGt(coll, 0, "victim position was touched");
    }

    function test_nonOwnerCannotExecute() public {
        Position p = _open3x();
        Action memory a = _openAction(30_000, 1.2e18);
        vm.prank(makeAddr("attacker"));
        vm.expectRevert(Position.NotOwner.selector);
        p.execute(a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));
    }

    function test_executeAsOwnerOnlyFromFactory() public {
        Position p = _open3x();
        Action memory a = _openAction(30_000, 1.2e18);
        vm.prank(user);
        vm.expectRevert(Position.NotFactory.selector);
        p.executeAsOwner(a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));
    }

    // ------------------------------------------------------------------ open

    function test_open3xLandsAtExpectedHealthFactor() public {
        Position p = _open3x();
        (uint256 collateral, uint256 debt) = _state(p);

        // 1000 USDC equity at 3x: swap 3000 USDC, borrow 2000.
        assertApproxEqAbs(debt, 2 * EQUITY, 2, "debt should equal the flashed amount");
        assertApproxEqRel(collateral, _wethFor(3 * EQUITY), 0.01e18, "collateral off");

        // HF = 3 * lltv / 2 = 1.29
        uint256 hf = p.healthFactor(market);
        assertApproxEqRel(hf, 1.29e18, 0.01e18, "HF should be ~1.29");
        console.log("3x open: collateral(wei)", collateral, "debt(USDC)", debt / 1e6);
        console.log("HF (wad)", hf);

        assertEq(IERC20(USDC).balanceOf(address(p)), 0, "USDC stranded in position");
        assertEq(IERC20(WETH).balanceOf(address(p)), 0, "WETH stranded in position");
    }

    /// Positive slippage must land in the position, not be stranded.
    function test_openSuppliesFullRealizedBalanceNotMinOut() public {
        Action memory a = _openAction(30_000, 1.2e18);
        uint256 sell = a.maxSell;
        uint256 fair = _wethFor(sell);
        uint256 generous = (fair * 105) / 100; // venue over-delivers 5%

        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);
        vm.prank(user);
        factory.execute(0, a, _swapCall(USDC, WETH, sell, generous));

        (uint256 collateral,) = _state(Position(predicted));
        assertEq(collateral, generous, "supplied minOut instead of the realized balance");
        assertEq(IERC20(WETH).balanceOf(predicted), 0, "surplus stranded");
    }

    function test_openRevertsBelowHealthFactorFloor() public {
        // 6x at lltv 0.86 => HF = 6*0.86/5 = 1.032, below a 1.20 floor.
        Action memory a = _openAction(60_000, 1.2e18);
        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);

        // Selector only: the realized HF lands a few wei off 1.032e18 because the swap
        // rounds, and pinning the exact value would make this test fail on price drift.
        vm.prank(user);
        vm.expectPartialRevert(Position.Unhealthy.selector);
        factory.execute(0, a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));
    }

    /// The floor is the only thing standing between an under-delivered fill and silently
    /// worse leverage than the user asked for, so also check it admits a healthy open.
    function test_healthFactorFloorAdmitsHealthyOpen() public {
        Action memory a = _openAction(60_000, 1.03e18); // 6x => HF ~1.032, floor 1.03
        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);
        vm.prank(user);
        factory.execute(0, a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));

        assertGe(Position(predicted).healthFactor(market), 1.03e18);
    }

    /// Past 1/(1-lltv) = 7.14x Morpho itself rejects the borrow.
    function test_openBeyondLltvCeilingRevertsInMorpho() public {
        Action memory a = _openAction(80_000, 1.0e18);
        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);
        vm.prank(user);
        vm.expectRevert();
        factory.execute(0, a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));
    }

    function test_expiredDeadlineReverts() public {
        Action memory a = _openAction(30_000, 1.2e18);
        a.deadline = block.timestamp - 1;
        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);
        vm.prank(user);
        vm.expectRevert(Position.Expired.selector);
        factory.execute(0, a, _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell)));
    }

    // ------------------------------------------------------------------ increase

    function test_increaseAddsExposureAndLowersHealthFactor() public {
        Position p = _open3x();
        uint256 hfBefore = p.healthFactor(market);
        (uint256 collBefore, uint256 debtBefore) = _state(p);

        uint256 extra = 200e6;
        Action memory a = _openAction(30_000, 1.05e18);
        a.mode = Mode.INCREASE;
        a.equity = 0;
        a.flash = 0;
        a.borrowAmount = extra;
        a.maxSell = extra;
        a.minOut = (_wethFor(extra) * 995) / 1000;

        vm.prank(user);
        p.execute(a, _swapCall(USDC, WETH, extra, _wethFor(extra)));

        (uint256 collAfter, uint256 debtAfter) = _state(p);
        assertGt(collAfter, collBefore, "collateral did not grow");
        assertApproxEqAbs(debtAfter, debtBefore + extra, 2, "debt did not grow by borrowAmount");
        assertLt(p.healthFactor(market), hfBefore, "HF should fall when adding leverage");
    }

    // ------------------------------------------------------------------ reduce

    /**
     * A proportional partial close leaves the health factor EXACTLY unchanged: halving both
     * sides of HF = collateral*price*lltv/debt cancels out. This is the strongest single
     * property test for the reduce path.
     */
    function test_proportionalPartialCloseLeavesHealthFactorUnchanged() public {
        Position p = _open3x();
        uint256 hfBefore = p.healthFactor(market);
        (uint256 collBefore, uint256 debtBefore) = _state(p);

        uint256 repay = debtBefore / 2;
        uint256 withdraw = collBefore / 2;

        Action memory a = _openAction(30_000, 1.2e18);
        a.mode = Mode.REDUCE;
        a.equity = 0;
        a.flash = repay;
        a.repayAssets = repay;
        a.withdrawAmount = withdraw;
        a.maxSell = withdraw;
        a.minOut = repay; // must at least cover the flash

        vm.prank(user);
        p.execute(a, _swapCall(WETH, USDC, withdraw, _usdcFor(withdraw)));

        (uint256 collAfter, uint256 debtAfter) = _state(p);
        assertApproxEqRel(collAfter, collBefore / 2, 0.001e18, "collateral not halved");
        assertApproxEqRel(debtAfter, debtBefore / 2, 0.001e18, "debt not halved");
        assertApproxEqRel(p.healthFactor(market), hfBefore, 0.001e18, "HF drifted on a proportional close");

        // Selling half the collateral yields more than half the debt; the surplus is equity
        // and must reach the user, not sit in the position.
        assertGt(IERC20(USDC).balanceOf(user), 0, "surplus not swept to receiver");
        assertEq(IERC20(USDC).balanceOf(address(p)), 0, "USDC stranded");
        assertEq(IERC20(WETH).balanceOf(address(p)), 0, "WETH stranded");
    }

    /// Deleverage: repay debt without withdrawing proportional collateral -> HF rises.
    function test_deleverageRaisesHealthFactor() public {
        Position p = _open3x();
        uint256 hfBefore = p.healthFactor(market);
        (uint256 collBefore, uint256 debtBefore) = _state(p);

        uint256 repay = debtBefore / 4;
        // Withdraw only just enough collateral to cover the repay.
        uint256 withdraw = (_wethFor(repay) * 101) / 100;

        Action memory a = _openAction(30_000, 1.2e18);
        a.mode = Mode.REDUCE;
        a.equity = 0;
        a.flash = repay;
        a.repayAssets = repay;
        a.withdrawAmount = withdraw;
        a.maxSell = withdraw;
        a.minOut = repay;

        vm.prank(user);
        p.execute(a, _swapCall(WETH, USDC, withdraw, _usdcFor(withdraw)));

        (uint256 collAfter, uint256 debtAfter) = _state(p);
        assertLt(debtAfter, debtBefore);
        assertLt(collAfter, collBefore);
        assertGt(p.healthFactor(market), hfBefore, "deleverage should raise HF");
    }

    /// Full close: repay by SHARES so the debt closes exactly, then withdraw everything.
    function test_fullCloseByShares() public {
        Position p = _open3x();
        bytes32 id = MorphoLib.id(market);
        (, uint128 borrowShares, uint128 collateral) = MORPHO.position(id, address(p));
        (uint256 collBefore, uint256 debtBefore) = _state(p);
        assertGt(debtBefore, 0);

        Action memory a = _openAction(30_000, 0); // no HF floor: there will be no debt
        a.mode = Mode.REDUCE;
        a.equity = 0;
        // Buffer covers the round-up that repay(shares) applies to the asset cost.
        a.flash = debtBefore + 10;
        a.repayShares = borrowShares;
        a.repayAssets = 0;
        a.withdrawAmount = collateral;
        a.maxSell = collateral;
        a.minOut = a.flash;

        uint256 userUsdcBefore = IERC20(USDC).balanceOf(user);
        vm.prank(user);
        p.execute(a, _swapCall(WETH, USDC, collateral, _usdcFor(collateral)));

        (uint256 collAfter, uint256 debtAfter) = _state(p);
        assertEq(debtAfter, 0, "repay by shares left residual debt");
        assertEq(collAfter, 0, "collateral not fully withdrawn");
        assertEq(IERC20(USDC).balanceOf(address(p)), 0, "USDC stranded");
        assertEq(IERC20(WETH).balanceOf(address(p)), 0, "WETH stranded");

        // Round-trip at a flat price returns roughly the original equity.
        uint256 returned = IERC20(USDC).balanceOf(user) - userUsdcBefore;
        assertApproxEqRel(returned, EQUITY, 0.02e18, "equity not returned on close");
        console.log("full close returned (USDC)", returned / 1e6, "of", EQUITY / 1e6);
        assertEq(p.healthFactor(market), type(uint256).max, "no debt should be infinite HF");
        assertGt(collBefore, 0);
    }

    // ------------------------------------------------------------------ security

    function test_nonAllowlistedTargetReverts() public {
        Action memory a = _openAction(30_000, 1.2e18);
        SwapCall memory s = _swapCall(USDC, WETH, a.maxSell, _wethFor(a.maxSell));
        address evil = address(new MockBebopRouter());
        s.target = evil;

        address predicted = factory.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(Position.TargetNotAllowed.selector, evil));
        factory.execute(0, a, s);
    }

    /// The allow-listed target takes the approval and delivers nothing. Only the minOut
    /// delta assertion stands between us and a total loss.
    function test_greedyVenueCaughtByMinOut() public {
        GreedyRouter greedy = new GreedyRouter();
        PositionFactory f = new PositionFactory(MORPHO, address(greedy), settlement);

        Action memory a = _openAction(30_000, 1.2e18);
        address predicted = f.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);

        vm.prank(user);
        vm.expectRevert(
            abi.encodeWithSelector(Position.Underbought.selector, 0, a.minOut)
        );
        f.execute(
            0,
            a,
            SwapCall({
                target: address(greedy),
                approvalTarget: address(greedy),
                data: abi.encodeCall(GreedyRouter.swap, (USDC, WETH, a.maxSell, 0))
            })
        );
    }

    /// A venue that under-spends leaves a dangling allowance; we must refuse to continue.
    function test_residualAllowanceRejected() public {
        LazyRouter lazy = new LazyRouter();
        PositionFactory f = new PositionFactory(MORPHO, address(lazy), settlement);

        Action memory a = _openAction(30_000, 1.2e18);
        address predicted = f.positionOf(user, 0);
        vm.prank(user);
        IERC20(USDC).approve(predicted, EQUITY);

        // LazyRouter spends half; USDC's approve-to-zero still clears it, so the invariant
        // that actually fires here is Morpho's borrow health check downstream. Either way
        // the transaction must not succeed.
        vm.prank(user);
        vm.expectRevert();
        f.execute(
            0,
            a,
            SwapCall({
                target: address(lazy),
                approvalTarget: address(lazy),
                data: abi.encodeCall(LazyRouter.swap, (USDC, WETH, a.maxSell, _wethFor(a.maxSell)))
            })
        );
    }

    function test_flashCallbackRejectsNonMorphoCaller() public {
        Position p = Position(factory.deploy(user, 0));
        vm.expectRevert(Position.NotMorpho.selector);
        p.onMorphoFlashLoan(1, "");
    }

    /// Morpho itself calling us with a payload we never committed to must fail.
    function test_flashCallbackRejectsUncommittedContext() public {
        Position p = Position(factory.deploy(user, 0));
        vm.prank(address(MORPHO));
        vm.expectRevert(Position.BadFlashContext.selector);
        p.onMorphoFlashLoan(1, hex"deadbeef");
    }

    function test_initializeIsOneShot() public {
        Position p = Position(factory.deploy(user, 0));
        vm.expectRevert(Position.AlreadyInitialized.selector);
        p.initialize(makeAddr("attacker"));
    }
}
