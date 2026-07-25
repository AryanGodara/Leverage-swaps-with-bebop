// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Clones} from "openzeppelin/proxy/Clones.sol";
import {IMorpho} from "./interfaces/IMorpho.sol";
import {Position, Action, SwapCall} from "./Position.sol";

/**
 * Deterministic position accounts.
 *
 * The address must be knowable before deployment, because it goes into the Bebop quote as
 * `taker_address` and the maker signs over it. CREATE2 gives us that.
 *
 * The salt commits to (owner, index) only. The CoW-era reference design folded the whole
 * trade intent into the salt because its bootstrap() was publicly callable and needed to
 * be grief-proof; here `deploy` sets the owner from the salt itself, so a griefer
 * deploying someone's position early accomplishes nothing.
 */
contract PositionFactory {
    /// The clone implementation. Deployed here so it can bind FACTORY without circularity.
    address public immutable IMPL;

    event Deployed(address indexed owner, uint96 index, address position);

    constructor(IMorpho morpho, address bebopRouter, address bebopSettlement) {
        IMPL = address(new Position(morpho, bebopRouter, bebopSettlement, address(this)));
    }

    function salt(address owner, uint96 index) public pure returns (bytes32) {
        return bytes32((uint256(uint160(owner)) << 96) | uint256(index));
    }

    /// The address a position will have, whether or not it exists yet.
    function positionOf(address owner, uint96 index) public view returns (address) {
        return Clones.predictDeterministicAddress(IMPL, salt(owner, index), address(this));
    }

    /// Idempotent: returns the existing position if already deployed.
    function deploy(address owner, uint96 index) public returns (address p) {
        p = positionOf(owner, index);
        if (p.code.length == 0) {
            Clones.cloneDeterministic(IMPL, salt(owner, index));
            Position(p).initialize(owner);
            emit Deployed(owner, index, p);
        }
    }

    /// Deploy (if needed) and act, in one transaction. Salt is derived from msg.sender, so
    /// this can only ever reach the caller's own position.
    function execute(uint96 index, Action calldata a, SwapCall calldata s) external returns (address p) {
        p = deploy(msg.sender, index);
        Position(p).executeAsOwner(a, s);
    }
}
