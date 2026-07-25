// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";

/// ponytail: minimal inline interfaces instead of the aave-v3-origin submodule.
/// Swap these for `import {IPool} from "aave-v3-origin/..."` once we write the
/// leverage contracts and need flashLoanSimple + supply + borrow.
interface IPoolAddressesProvider {
    function getPool() external view returns (address);
    function getPriceOracle() external view returns (address);
}

interface IPool {
    function getReservesList() external view returns (address[] memory);
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function borrow(address asset, uint256 amount, uint256 rateMode, uint16 referral, address onBehalfOf)
        external;
    function getUserAccountData(address user)
        external
        view
        returns (
            uint256 totalCollateralBase,
            uint256 totalDebtBase,
            uint256 availableBorrowsBase,
            uint256 currentLiquidationThreshold,
            uint256 ltv,
            uint256 healthFactor
        );
}

interface IAaveOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

/// Proves fork testing works end to end and that the addresses in src/config.ts
/// are the ones Aave's own registry points at. If Aave redeploys, this fails loudly.
contract AaveForkTest is Test {
    // Mirrors AAVE.base + TOKENS.base in src/config.ts. Keep the two in sync.
    address constant PROVIDER = 0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D;
    address constant POOL = 0xA238Dd80C259a72e81d7e4664a9801593F98d1c5;
    address constant ORACLE = 0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    // Pinned so the fork cache is reused and results are deterministic.
    uint256 constant FORK_BLOCK = 49_078_839;

    IPool pool = IPool(POOL);

    function setUp() public {
        vm.createSelectFork(vm.envOr("RPC_URL", string("https://mainnet.base.org")), FORK_BLOCK);
    }

    function test_configAddressesMatchAaveRegistry() public view {
        assertEq(IPoolAddressesProvider(PROVIDER).getPool(), POOL, "POOL drifted");
        assertEq(IPoolAddressesProvider(PROVIDER).getPriceOracle(), ORACLE, "ORACLE drifted");
    }

    function test_poolHasReservesForOurTokens() public view {
        address[] memory reserves = pool.getReservesList();
        assertGt(reserves.length, 0, "no reserves: fork did not load");

        bool weth;
        bool usdc;
        for (uint256 i; i < reserves.length; i++) {
            if (reserves[i] == WETH) weth = true;
            if (reserves[i] == USDC) usdc = true;
        }
        assertTrue(weth, "WETH not a reserve");
        assertTrue(usdc, "USDC not a reserve");
    }

    function test_oraclePricesAreSane() public view {
        // Aave base currency is USD with 8 decimals.
        uint256 ethUsd = IAaveOracle(ORACLE).getAssetPrice(WETH) / 1e8;
        uint256 usdcUsd = IAaveOracle(ORACLE).getAssetPrice(USDC);
        console.log("WETH/USD", ethUsd);
        assertGt(ethUsd, 100, "ETH price implausibly low");
        assertLt(ethUsd, 100_000, "ETH price implausibly high");
        assertApproxEqRel(usdcUsd, 1e8, 0.02e18, "USDC off peg");
    }

    /// A fresh address has no position: zero collateral and an infinite health factor.
    /// Note: do NOT use 0xdead here — it holds real burned collateral on Base.
    function test_freshAccountHasNoPosition() public {
        (uint256 collateral, uint256 debt,,,, uint256 hf) = pool.getUserAccountData(makeAddr("fresh"));
        assertEq(collateral, 0);
        assertEq(debt, 0);
        assertEq(hf, type(uint256).max, "expected max HF with no debt");
    }
}
