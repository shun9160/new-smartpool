// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Types} from "../libraries/Types.sol";

/// @notice プロトコルごとの操作。Vault から delegatecall で呼ばれる。
/// @dev 実装はストレージを持たない（immutable のみ）。受取先は常に address(this)（= Vault）にすること。
interface ILiquidityAdapter {
    function swap(Types.PoolInfo calldata pool, address tokenIn, uint256 amountIn, uint256 minAmountOut)
        external
        returns (uint256 amountOut);

    function mint(Types.PoolInfo calldata pool, Types.MintParams calldata p)
        external
        returns (uint256 tokenId, uint128 liquidity, uint256 used0, uint256 used1);

    function increase(
        Types.PoolInfo calldata pool,
        uint256 tokenId,
        uint256 amount0Desired,
        uint256 amount1Desired,
        uint256 amount0Min,
        uint256 amount1Min
    ) external returns (uint128 liquidity, uint256 used0, uint256 used1);

    /// @notice 手数料だけを回収する（元本には触れない）
    function collectFees(Types.PoolInfo calldata pool, uint256 tokenId) external returns (uint256 fee0, uint256 fee1);

    /// @notice 流動性をすべて解除して元本を回収し、ポジションを閉じる。先に collectFees を呼ぶこと。
    function decreaseAll(Types.PoolInfo calldata pool, uint256 tokenId, uint256 amount0Min, uint256 amount1Min)
        external
        returns (uint256 amount0, uint256 amount1);
}
