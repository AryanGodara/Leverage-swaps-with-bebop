// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "openzeppelin/token/ERC20/IERC20.sol";

/**
 * Stands in for BebopRouter / BebopSettlement.
 *
 * Faithful on the one thing that matters structurally: it pulls from `msg.sender`, because
 * BebopSettlement.swapSingle has no taker-signature parameter and therefore treats
 * msg.sender as the taker. Must be pre-funded with the buy token.
 */
contract MockBebopRouter {
    function swap(address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount) external {
        IERC20(sellToken).transferFrom(msg.sender, address(this), sellAmount);
        IERC20(buyToken).transfer(msg.sender, buyAmount);
    }
}

/// Takes the approval and delivers nothing. Proves the minOut delta assertion is what
/// actually protects us, not the target allow-list.
contract GreedyRouter {
    function swap(address sellToken, address, uint256 sellAmount, uint256) external {
        IERC20(sellToken).transferFrom(msg.sender, address(this), sellAmount);
    }
}

/// Leaves a dangling allowance by spending less than approved, so we can prove the
/// residual-allowance assertion fires.
contract LazyRouter {
    function swap(address sellToken, address buyToken, uint256 sellAmount, uint256 buyAmount) external {
        IERC20(sellToken).transferFrom(msg.sender, address(this), sellAmount / 2);
        IERC20(buyToken).transfer(msg.sender, buyAmount);
    }
}
