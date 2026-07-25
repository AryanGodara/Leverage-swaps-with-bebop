// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "openzeppelin/token/ERC20/IERC20.sol";
import {SafeERC20} from "openzeppelin/token/ERC20/utils/SafeERC20.sol";
import {
    IMorpho, IMorphoFlashLoanCallback, IMorphoOracle, MarketParams, MorphoLib
} from "./interfaces/IMorpho.sol";

enum Mode {
    OPEN,
    INCREASE,
    REDUCE
}

/// The swap leg, taken verbatim from a Bebop quote response.
/// `target` is quote.tx.to, `data` is quote.tx.data, `approvalTarget` is quote.approvalTarget.
struct SwapCall {
    address target;
    address approvalTarget;
    bytes data;
}

/**
 * Everything the caller may choose, in one struct.
 *
 * This is the EIP-712 payload shape for the future relayer path. It deliberately binds
 * ECONOMIC BOUNDS and not calldata: a Bebop quote is fetched seconds before execution by
 * whoever submits, so binding `swap` into a signature would make relaying impossible.
 * `maxSell`, `minOut`, `minHealthFactor`, `deadline`, `receiver` and the market are all
 * enforced on-chain, which leaves a relayer exactly one degree of freedom — price
 * improvement — and no way to extract value beyond `minOut`.
 */
struct Action {
    Mode mode;
    MarketParams market;
    uint256 deadline;
    /// WAD. Asserted after the action; the whole tx reverts if the fill lands us below it.
    uint256 minHealthFactor;
    address receiver;
    /// OPEN: debt-token equity pulled from the owner.
    uint256 equity;
    /// OPEN and REDUCE: flash-loan size, in debt token. Morpho charges zero fee.
    uint256 flash;
    /// INCREASE: extra debt to draw.
    uint256 borrowAmount;
    /// REDUCE: repay by shares (exact, preferred). Set to borrowShares for a full close.
    uint256 repayShares;
    /// REDUCE: used only when repayShares == 0.
    uint256 repayAssets;
    /// REDUCE: collateral to withdraw and sell.
    uint256 withdrawAmount;
    /// Hard cap on what the swap may consume.
    uint256 maxSell;
    /// Hard floor on what the swap must return.
    uint256 minOut;
}

/**
 * One leveraged position on one Morpho Blue market.
 *
 * Deployed as a CREATE2 clone so its address is known before it exists — required because
 * Bebop's `taker_address` must be the contract that executes the swap, and
 * BebopSettlement.swapSingle has no taker-signature parameter, so `msg.sender` IS the
 * taker's authorization.
 *
 * Why one clone per position rather than a shared manager authorized over the user's own
 * Morpho account: Morpho's setAuthorization is GLOBAL across every market, so authorizing
 * a manager would hand it power over any unrelated Morpho position the user holds.
 */
contract Position is IMorphoFlashLoanCallback {
    using SafeERC20 for IERC20;

    // Shared across all clones: immutables live in the implementation's bytecode.
    IMorpho public immutable MORPHO;
    address public immutable BEBOP_ROUTER;
    address public immutable BEBOP_SETTLEMENT;
    address public immutable FACTORY;

    /// Per-clone.
    address public owner;

    /// Transient slot holding keccak(flash payload) while a flash loan is in flight.
    /// Morpho's callback carries no initiator field, so this is what proves we started it.
    uint256 private constant CTX_SLOT = 0;

    error AlreadyInitialized();
    error NotOwner();
    error NotFactory();
    error NotMorpho();
    error BadFlashContext();
    error Expired();
    error TargetNotAllowed(address target);
    error SwapFailed(bytes reason);
    error Oversold(uint256 spent, uint256 maxSell);
    error Underbought(uint256 bought, uint256 minOut);
    error ResidualAllowance(uint256 remaining);
    error Unhealthy(uint256 healthFactor, uint256 minHealthFactor);
    error NothingToSwap();

    event Executed(Mode mode, uint256 collateral, uint256 debt, uint256 healthFactor);

    constructor(IMorpho morpho, address bebopRouter, address bebopSettlement, address factory) {
        MORPHO = morpho;
        BEBOP_ROUTER = bebopRouter;
        BEBOP_SETTLEMENT = bebopSettlement;
        FACTORY = factory;
    }

    function initialize(address owner_) external {
        if (owner != address(0)) revert AlreadyInitialized();
        owner = owner_;
    }

    // ---------------------------------------------------------------- entrypoints

    function execute(Action calldata a, SwapCall calldata s) external {
        if (msg.sender != owner) revert NotOwner();
        _execute(a, s);
    }

    /// Lets the factory deploy and act in one transaction. The factory derives the clone
    /// salt from its caller, so it can only ever reach that caller's own position.
    function executeAsOwner(Action calldata a, SwapCall calldata s) external {
        if (msg.sender != FACTORY) revert NotFactory();
        _execute(a, s);
    }

    function _execute(Action calldata a, SwapCall calldata s) internal {
        if (block.timestamp > a.deadline) revert Expired();

        if (a.mode == Mode.OPEN) {
            IERC20(a.market.loanToken).safeTransferFrom(owner, address(this), a.equity);
            _flash(a, s);
        } else if (a.mode == Mode.REDUCE) {
            _flash(a, s);
        } else {
            // INCREASE needs no flash: the borrow happens before the swap.
            MORPHO.borrow(a.market, a.borrowAmount, 0, address(this), address(this));
            _swap(s, a.market.loanToken, a.market.collateralToken, a.maxSell, a.minOut);
            _supplyAll(a.market);
        }

        _sweep(a.market.loanToken, a.receiver);
        if (a.mode == Mode.REDUCE) _sweep(a.market.collateralToken, a.receiver);
        _assertHealthy(a.market, a.minHealthFactor);
    }

    // ---------------------------------------------------------------- flash window

    function _flash(Action calldata a, SwapCall calldata s) private {
        bytes memory payload = abi.encode(a, s);
        bytes32 ctx = keccak256(payload);
        assembly {
            tstore(CTX_SLOT, ctx)
        }
        MORPHO.flashLoan(a.market.loanToken, a.flash, payload);
        assembly {
            tstore(CTX_SLOT, 0)
        }
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != address(MORPHO)) revert NotMorpho();
        bytes32 expected;
        assembly {
            expected := tload(CTX_SLOT)
        }
        // keccak of any payload is never 0, so this also rejects an uninitiated callback.
        if (expected != keccak256(data)) revert BadFlashContext();

        (Action memory a, SwapCall memory s) = abi.decode(data, (Action, SwapCall));

        if (a.mode == Mode.OPEN) {
            // debt token (equity + flash) -> collateral, then supply everything realized
            _swapMemory(s, a.market.loanToken, a.market.collateralToken, a.maxSell, a.minOut);
            _supplyAll(a.market);
            // Borrow exactly the flash amount: zero fee means no premium rounding to get wrong.
            MORPHO.borrow(a.market, assets, 0, address(this), address(this));
        } else {
            // Debt first, so Morpho never sees an under-collateralised intermediate state.
            uint256 cost = a.repayShares > 0 ? _repayShares(a) : a.repayAssets;
            if (a.repayShares == 0) {
                IERC20(a.market.loanToken).forceApprove(address(MORPHO), cost);
                MORPHO.repay(a.market, cost, 0, address(this), "");
            }
            MORPHO.withdrawCollateral(a.market, a.withdrawAmount, address(this), address(this));
            _swapMemory(s, a.market.collateralToken, a.market.loanToken, a.maxSell, a.minOut);
        }

        // Let Morpho pull the loan back. Exact, because the fee is zero.
        IERC20(a.market.loanToken).forceApprove(address(MORPHO), assets);
    }

    /// repay(shares) closes the debt exactly in share terms but rounds the ASSET cost UP,
    /// so a full close costs marginally more than what was borrowed. Approving the actual
    /// returned cost (rather than a precomputed guess) is what keeps this exact.
    function _repayShares(Action memory a) private returns (uint256 spent) {
        IERC20(a.market.loanToken).forceApprove(address(MORPHO), type(uint256).max);
        (spent,) = MORPHO.repay(a.market, 0, a.repayShares, address(this), "");
        IERC20(a.market.loanToken).forceApprove(address(MORPHO), 0);
    }

    // ---------------------------------------------------------------- swap

    function _swap(SwapCall calldata s, address sellToken, address buyToken, uint256 maxSell, uint256 minOut)
        private
        returns (uint256 bought)
    {
        return _run(s.target, s.approvalTarget, s.data, sellToken, buyToken, maxSell, minOut);
    }

    function _swapMemory(SwapCall memory s, address sellToken, address buyToken, uint256 maxSell, uint256 minOut)
        private
        returns (uint256 bought)
    {
        return _run(s.target, s.approvalTarget, s.data, sellToken, buyToken, maxSell, minOut);
    }

    /**
     * Executes calldata we did not build. The safety comes from bounds, not from trust:
     *  - target is allow-listed to Bebop's router and settlement contracts
     *  - the sell approval is exactly maxSell and is reset to 0 immediately
     *  - success is judged by token balance DELTAS, never by the return value
     *
     * Together these make a hostile `approvalTarget` unprofitable: the most it can take is
     * maxSell, and doing so leaves `bought` short of minOut, which reverts everything.
     * That matters because BebopRouter.swap accepts arbitrary `Hook[]`.
     */
    function _run(
        address target,
        address approvalTarget,
        bytes memory data,
        address sellToken,
        address buyToken,
        uint256 maxSell,
        uint256 minOut
    ) private returns (uint256 bought) {
        if (target != BEBOP_ROUTER && target != BEBOP_SETTLEMENT) revert TargetNotAllowed(target);
        if (minOut == 0 || maxSell == 0) revert NothingToSwap();

        uint256 sellBefore = IERC20(sellToken).balanceOf(address(this));
        uint256 buyBefore = IERC20(buyToken).balanceOf(address(this));

        IERC20(sellToken).forceApprove(approvalTarget, maxSell);
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) revert SwapFailed(ret);
        IERC20(sellToken).forceApprove(approvalTarget, 0);

        uint256 spent = sellBefore - IERC20(sellToken).balanceOf(address(this));
        bought = IERC20(buyToken).balanceOf(address(this)) - buyBefore;

        if (spent > maxSell) revert Oversold(spent, maxSell);
        if (bought < minOut) revert Underbought(bought, minOut);
        uint256 residual = IERC20(sellToken).allowance(address(this), approvalTarget);
        if (residual != 0) revert ResidualAllowance(residual);
    }

    // ---------------------------------------------------------------- morpho helpers

    /// Supplies the FULL realized collateral balance, never minOut, so positive slippage
    /// lands in the position instead of being stranded here.
    function _supplyAll(MarketParams memory p) private {
        uint256 bal = IERC20(p.collateralToken).balanceOf(address(this));
        if (bal == 0) return;
        IERC20(p.collateralToken).forceApprove(address(MORPHO), bal);
        MORPHO.supplyCollateral(p, bal, address(this), "");
    }

    function _sweep(address token, address to) private {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) IERC20(token).safeTransfer(to, bal);
    }

    function _assertHealthy(MarketParams memory p, uint256 minHealthFactor) private {
        MORPHO.accrueInterest(p); // no-op if already accrued this block
        (uint256 collateral, uint256 debt, uint256 hf) = _state(p);
        if (hf < minHealthFactor) revert Unhealthy(hf, minHealthFactor);
        emit Executed(Mode.OPEN, collateral, debt, hf);
    }

    /// WAD-scaled. type(uint256).max when there is no debt.
    /// Reads market totals as-is, so call after an action that accrued (borrow/repay do).
    function healthFactor(MarketParams memory p) public view returns (uint256) {
        (,, uint256 hf) = _state(p);
        return hf;
    }

    function _state(MarketParams memory p)
        private
        view
        returns (uint256 collateral, uint256 debt, uint256 hf)
    {
        bytes32 id = MorphoLib.id(p);
        (, uint128 borrowShares, uint128 coll) = MORPHO.position(id, address(this));
        collateral = coll;
        if (borrowShares == 0) return (collateral, 0, type(uint256).max);

        (,, uint128 totalBorrowAssets, uint128 totalBorrowShares,,) = MORPHO.market(id);
        debt = MorphoLib.toAssetsUp(borrowShares, totalBorrowAssets, totalBorrowShares);

        // Oracle price is collateral->loan scaled 1e36, which absorbs the decimals gap.
        uint256 value = (collateral * IMorphoOracle(p.oracle).price()) / MorphoLib.ORACLE_PRICE_SCALE;
        hf = (value * p.lltv) / debt;
    }
}
