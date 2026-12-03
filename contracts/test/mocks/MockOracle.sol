// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IPriceOracle} from "../../src/interfaces/IPriceOracle.sol";

/// @dev すべて 1 トークン = 1 USD、スワップは 1:1
contract MockOracle is IPriceOracle {
    mapping(bytes32 => uint256) public deviation;

    function setDeviation(bytes32 poolId, uint256 bps) external {
        deviation[poolId] = bps;
    }

    function quote(bytes32, address, uint256 amountIn) external pure returns (uint256) {
        return amountIn;
    }

    function deviationBps(bytes32 poolId) external view returns (uint256) {
        return deviation[poolId];
    }

    function valueUsd(address, uint256 amount) external pure returns (uint256) {
        return amount;
    }
}
