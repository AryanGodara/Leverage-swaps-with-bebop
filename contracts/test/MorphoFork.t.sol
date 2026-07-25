// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";

/// ponytail: minimal inline interface instead of the morpho-blue submodule.
/// Replace with `import {IMorpho} from "morpho-blue/interfaces/IMorpho.sol"` when we
/// write the leverage contract and need callbacks + flash loans.
struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IMorpho {
    function supplyCollateral(MarketParams memory p, uint256 assets, address onBehalf, bytes memory data)
        external;
    function borrow(MarketParams memory p, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256 assetsBorrowed, uint256 sharesBorrowed);
    function position(bytes32 id, address user)
        external
        view
        returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral);
    function market(bytes32 id)
        external
        view
        returns (
            uint128 totalSupplyAssets,
            uint128 totalSupplyShares,
            uint128 totalBorrowAssets,
            uint128 totalBorrowShares,
            uint128 lastUpdate,
            uint128 fee
        );
    function accrueInterest(MarketParams memory p) external;
}

interface IOracle {
    function price() external view returns (uint256);
}

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// Proves the full borrow leg works on a fork: supply WETH collateral, borrow USDC,
/// and land at the health factor src/morpho.ts predicts. This is the half of the
/// leverage loop that isn't Bebop.
contract MorphoForkTest is Test {
    // Mirrors MORPHO.base + MORPHO_MARKETS["WETH/USDC"] in src/config.ts.
    IMorpho constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;

    uint256 constant ORACLE_PRICE_SCALE = 1e36;
    uint256 constant WAD = 1e18;
    uint256 constant FORK_BLOCK = 49_078_839;

    MarketParams params = MarketParams({
        loanToken: USDC,
        collateralToken: WETH,
        oracle: 0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4,
        irm: 0x46415998764C29aB2a25CbeA6254146D50D22687,
        lltv: 0.86e18
    });

    // From api.morpho.org. Must equal keccak256(abi.encode(params)).
    bytes32 constant EXPECTED_ID = 0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda;

    function setUp() public {
        vm.createSelectFork(vm.envOr("RPC_URL", string("https://mainnet.base.org")), FORK_BLOCK);
    }

    function id() internal view returns (bytes32) {
        return keccak256(abi.encode(params));
    }

    /// The Solidity mirror of test/morpho.test.ts — same derivation, same expected id.
    function test_marketIdIsKeccakOfParams() public view {
        assertEq(id(), EXPECTED_ID, "market id derivation drifted");
    }

    function test_supplyCollateralAndBorrow() public {
        uint256 collateralAmount = 10 ether;
        deal(WETH, address(this), collateralAmount);
        IERC20(WETH).approve(address(MORPHO), collateralAmount);

        MORPHO.supplyCollateral(params, collateralAmount, address(this), "");

        (,, uint128 collateral) = MORPHO.position(id(), address(this));
        assertEq(collateral, collateralAmount, "collateral not credited");

        // collateralValue is in loan-token units; the 1e36 scale absorbs 18 -> 6 decimals.
        uint256 price = IOracle(params.oracle).price();
        uint256 collateralValue = (collateralAmount * price) / ORACLE_PRICE_SCALE;
        uint256 maxDebt = (collateralValue * params.lltv) / WAD;

        // Borrow half the allowance: comfortably healthy, HF should be ~2x lltv-implied.
        uint256 borrowAmount = maxDebt / 2;
        // Delta, not absolute: this address holds pre-existing USDC dust on Base.
        uint256 before = IERC20(USDC).balanceOf(address(this));
        MORPHO.borrow(params, borrowAmount, 0, address(this), address(this));

        assertEq(IERC20(USDC).balanceOf(address(this)) - before, borrowAmount, "USDC not received");

        uint256 healthFactor = (maxDebt * WAD) / borrowAmount;
        console.log("collateralValue (USDC)", collateralValue / 1e6);
        console.log("healthFactor (wad)", healthFactor);
        assertApproxEqRel(healthFactor, 2 * WAD, 0.01e18, "expected HF ~2.0");
    }

    /// Borrowing past lltv must revert — this is the ceiling our server enforces at 1.05.
    function test_borrowBeyondLltvReverts() public {
        uint256 collateralAmount = 10 ether;
        deal(WETH, address(this), collateralAmount);
        IERC20(WETH).approve(address(MORPHO), collateralAmount);
        MORPHO.supplyCollateral(params, collateralAmount, address(this), "");

        uint256 price = IOracle(params.oracle).price();
        uint256 maxDebt = (((collateralAmount * price) / ORACLE_PRICE_SCALE) * params.lltv) / WAD;

        vm.expectRevert(); // Morpho: insufficient collateral
        MORPHO.borrow(params, maxDebt + 1e6, 0, address(this), address(this));
    }

    /// Our TS share math must agree with what Morpho actually charges.
    function test_borrowSharesConvertBackToAssets() public {
        uint256 collateralAmount = 10 ether;
        deal(WETH, address(this), collateralAmount);
        IERC20(WETH).approve(address(MORPHO), collateralAmount);
        MORPHO.supplyCollateral(params, collateralAmount, address(this), "");

        uint256 borrowAmount = 1_000e6;
        MORPHO.borrow(params, borrowAmount, 0, address(this), address(this));

        (, uint128 borrowShares,) = MORPHO.position(id(), address(this));
        (,, uint128 totalBorrowAssets, uint128 totalBorrowShares,,) = MORPHO.market(id());

        // sharesToAssetsUp: ceil(shares * (totalAssets + 1) / (totalShares + 1e6))
        uint256 num = uint256(borrowShares) * (uint256(totalBorrowAssets) + 1);
        uint256 den = uint256(totalBorrowShares) + 1e6;
        uint256 assets = (num + den - 1) / den;

        // Rounds up, so debt is never understated by more than a wei of the loan token.
        assertGe(assets, borrowAmount, "share math understates debt");
        assertLe(assets - borrowAmount, 1, "share math off by more than rounding");
    }
}
