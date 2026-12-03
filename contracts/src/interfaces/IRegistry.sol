// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Types} from "../libraries/Types.sol";

interface IRegistry {
    function isKeeper(address account) external view returns (bool);
    function isTokenAllowed(address token) external view returns (bool);
    /// @notice プールが有効かつ両トークンが許可済み
    function isPoolAllowed(bytes32 poolId) external view returns (bool);
    function getPool(bytes32 poolId) external view returns (Types.PoolInfo memory);
    function adapterOf(Types.Protocol protocol) external view returns (address);
    function priceOracle() external view returns (address);
    function planRouter() external view returns (address);
    function feeDistributor() external view returns (address);
    function getLimits() external view returns (Types.Limits memory);
    function tokenDailyLimit(address token) external view returns (uint256);
    function planHash(uint256 planId, uint256 version) external view returns (bytes32);
    function categoryOf(address vault) external view returns (uint8);
    function getCategoryConfig(uint8 category) external view returns (Types.CategoryConfig memory);
}
