// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {IMorpho, IMorphoFlashLoanCallback, MarketParams, MorphoLib} from "../src/interfaces/IMorpho.sol";

interface IERC20 {
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/**
 * THE LOAD-BEARING ASSUMPTION.
 *
 * Morpho Blue is both our debt layer and our flash-loan source, so `open` re-enters
 * Morpho (supplyCollateral, borrow) from inside onMorphoFlashLoan. Morpho has no global
 * reentrancy guard and its own Bundler3 relies on this, but if it were guarded the whole
 * architecture would be wrong. This test exists so we find that out in 30 seconds rather
 * than after writing Position.sol.
 */
contract Probe is IMorphoFlashLoanCallback {
    IMorpho public immutable MORPHO;
    MarketParams public params;

    /// Which Morpho calls to attempt inside the callback.
    bool public doSupply;
    bool public doBorrow;
    bool public doRepayAndWithdraw;

    /// What repay(shares) actually cost, so callers can see the round-up.
    uint256 public assetsRepaid;

    constructor(IMorpho morpho_, MarketParams memory p) {
        MORPHO = morpho_;
        params = p;
    }

    function run(uint256 flashAmount, uint256 collateralAmount, bool supply_, bool borrow_, bool unwind_)
        external
    {
        doSupply = supply_;
        doBorrow = borrow_;
        doRepayAndWithdraw = unwind_;
        MORPHO.flashLoan(params.loanToken, flashAmount, abi.encode(collateralAmount));
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        require(msg.sender == address(MORPHO), "not morpho");
        uint256 collateralAmount = abi.decode(data, (uint256));
        MarketParams memory p = params;

        if (doSupply) {
            IERC20(p.collateralToken).approve(address(MORPHO), collateralAmount);
            MORPHO.supplyCollateral(p, collateralAmount, address(this), "");
        }
        if (doBorrow) {
            // Borrow exactly the flash amount, which is how a real open repays the loan.
            MORPHO.borrow(p, assets, 0, address(this), address(this));
        }
        if (doRepayAndWithdraw) {
            (, uint128 borrowShares,) = MORPHO.position(MorphoLib.id(p), address(this));
            IERC20(p.loanToken).approve(address(MORPHO), type(uint256).max);
            // shares => closes the debt exactly, but the ASSET cost rounds UP.
            (assetsRepaid,) = MORPHO.repay(p, 0, borrowShares, address(this), "");
            MORPHO.withdrawCollateral(p, collateralAmount, address(this), address(this));
        }

        // Let Morpho pull the loan back.
        IERC20(p.loanToken).approve(address(MORPHO), assets);
    }
}

contract MorphoReentrancyTest is Test {
    IMorpho constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    uint256 constant FORK_BLOCK = 49_078_839;

    MarketParams params = MarketParams({
        loanToken: USDC,
        collateralToken: WETH,
        oracle: 0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4,
        irm: 0x46415998764C29aB2a25CbeA6254146D50D22687,
        lltv: 0.86e18
    });

    Probe probe;

    function setUp() public {
        vm.createSelectFork(vm.envOr("RPC_URL", string("https://mainnet.base.org")), FORK_BLOCK);
        probe = new Probe(MORPHO, params);
    }

    /// Baseline: a bare flash loan with no reentrancy. If this fails, nothing else matters.
    function test_bareFlashLoanRepays() public {
        probe.run(100_000e6, 0, false, false, false);
    }

    function test_supplyCollateralInsideFlashCallback() public {
        deal(WETH, address(probe), 10 ether);
        probe.run(100_000e6, 10 ether, true, false, false);

        (,, uint128 collateral) = MORPHO.position(MorphoLib.id(params), address(probe));
        assertEq(collateral, 10 ether, "collateral not credited from inside callback");
    }

    /// The real open shape: supply collateral, then borrow the flash amount to repay it.
    function test_supplyAndBorrowInsideFlashCallback() public {
        deal(WETH, address(probe), 10 ether);
        uint256 flashAmount = 5_000e6;

        probe.run(flashAmount, 10 ether, true, true, false);

        bytes32 id = MorphoLib.id(params);
        (, uint128 borrowShares, uint128 collateral) = MORPHO.position(id, address(probe));
        assertEq(collateral, 10 ether, "collateral missing");
        assertGt(borrowShares, 0, "no debt recorded");

        (,, uint128 totalBorrowAssets, uint128 totalBorrowShares,,) = MORPHO.market(id);
        uint256 debt = MorphoLib.toAssetsUp(borrowShares, totalBorrowAssets, totalBorrowShares);
        assertApproxEqAbs(debt, flashAmount, 1, "debt should equal the flashed amount");

        // Flash was repaid from the borrow, so the probe keeps the originally flashed USDC.
        assertEq(IERC20(USDC).balanceOf(address(probe)), flashAmount, "unexpected USDC left over");
        console.log("open-shape reentrancy OK: debt (USDC)", debt / 1e6);
    }

    /**
     * The reduce/close shape: repay by shares and withdraw collateral, all inside the
     * callback.
     *
     * The 1 USDC buffer is load-bearing and is the real lesson here. repay(shares=all)
     * closes the debt exactly in SHARE terms, but converts to assets with a round-UP, so
     * it costs marginally more than what was borrowed. Without a buffer the flash
     * repayment comes up short and Morpho's transferFrom reverts. Position.sol must
     * therefore size the reduce flash from toAssetsUp(borrowShares) plus a small margin,
     * not from the amount originally borrowed.
     */
    function test_repayAndWithdrawInsideFlashCallback() public {
        deal(WETH, address(probe), 10 ether);
        deal(USDC, address(probe), 1e6);
        uint256 flashAmount = 5_000e6;

        probe.run(flashAmount, 10 ether, true, true, true);

        bytes32 id = MorphoLib.id(params);
        (, uint128 borrowShares, uint128 collateral) = MORPHO.position(id, address(probe));
        assertEq(borrowShares, 0, "repay by shares left residual debt");
        assertEq(collateral, 0, "collateral not fully withdrawn");
        assertEq(IERC20(WETH).balanceOf(address(probe)), 10 ether, "collateral not returned");

        // Quantify the round-up so a regression in our sizing math is visible.
        uint256 overpay = probe.assetsRepaid() - flashAmount;
        console.log("repay(shares) round-up, in USDC wei:", overpay);
        assertLe(overpay, 2, "round-up larger than expected; revisit flash sizing");
    }

    /// Borrowing past lltv must still revert from inside the callback — the guard is live.
    function test_healthCheckStillEnforcedInsideCallback() public {
        deal(WETH, address(probe), 1 ether);
        // 1 WETH ~= $1858, lltv 0.86 => ~1598 USDC max. Flash (and therefore borrow) 5000.
        vm.expectRevert(); // Morpho: insufficient collateral
        probe.run(5_000e6, 1 ether, true, true, false);
    }
}
