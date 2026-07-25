// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Market identity is keccak256(abi.encode(MarketParams)) — content-addressed, nothing
/// is registered. Morpho's own source wraps this in a `type Id is bytes32` UDVT; plain
/// bytes32 is ABI-identical and saves the ceremony.
struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    /// WAD-scaled max LTV, immutable per market. 0.86e18 on our two Base markets.
    uint256 lltv;
}

/// Morpho Blue. Both our debt layer and our (zero-fee) flash-loan source.
interface IMorpho {
    // --- lend side (we don't use these, but flashLoan capacity comes from them) ---
    function supply(MarketParams memory p, uint256 assets, uint256 shares, address onBehalf, bytes memory data)
        external
        returns (uint256 assetsSupplied, uint256 sharesSupplied);
    function withdraw(MarketParams memory p, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256 assetsWithdrawn, uint256 sharesWithdrawn);

    // --- borrow side ---
    /// No authorization needed when onBehalf == msg.sender.
    function borrow(MarketParams memory p, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256 assetsBorrowed, uint256 sharesBorrowed);
    /// Pass `shares` (not assets) to repay the debt EXACTLY — this is how we avoid the
    /// interest-accrual dust that Aave's type(uint256).max exists to paper over.
    function repay(MarketParams memory p, uint256 assets, uint256 shares, address onBehalf, bytes memory data)
        external
        returns (uint256 assetsRepaid, uint256 sharesRepaid);

    // --- collateral (not share-based: read position().collateral and pass assets) ---
    function supplyCollateral(MarketParams memory p, uint256 assets, address onBehalf, bytes memory data)
        external;
    function withdrawCollateral(MarketParams memory p, uint256 assets, address onBehalf, address receiver)
        external;

    /// Sends `assets` to msg.sender, calls onMorphoFlashLoan, then pulls `assets` back.
    /// Zero fee. Repay by approving Morpho for exactly `assets`.
    function flashLoan(address token, uint256 assets, bytes calldata data) external;

    function accrueInterest(MarketParams memory p) external;

    // --- views ---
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
    function idToMarketParams(bytes32 id)
        external
        view
        returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv);

    /// NOTE: authorization is GLOBAL across every market, not per-market. This is why we
    /// use one clone per position instead of authorizing a shared manager over the user's
    /// own Morpho account.
    function setAuthorization(address authorized, bool newIsAuthorized) external;
    function isAuthorized(address authorizer, address authorized) external view returns (bool);
}

interface IMorphoFlashLoanCallback {
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external;
}

/// Collateral price in loan-token units, scaled by 1e36 (absorbs the decimals gap).
interface IMorphoOracle {
    function price() external view returns (uint256);
}

library MorphoLib {
    uint256 internal constant ORACLE_PRICE_SCALE = 1e36;
    uint256 internal constant WAD = 1e18;
    /// Morpho's share-inflation guards. Omitting them gives wrong debt on thin markets.
    uint256 internal constant VIRTUAL_SHARES = 1e6;
    uint256 internal constant VIRTUAL_ASSETS = 1;

    function id(MarketParams memory p) internal pure returns (bytes32) {
        return keccak256(abi.encode(p));
    }

    /// ceil(shares * (totalAssets + 1) / (totalShares + 1e6)) — rounds debt UP.
    function toAssetsUp(uint256 shares, uint256 totalAssets, uint256 totalShares)
        internal
        pure
        returns (uint256)
    {
        uint256 num = shares * (totalAssets + VIRTUAL_ASSETS);
        uint256 den = totalShares + VIRTUAL_SHARES;
        return (num + den - 1) / den;
    }
}
