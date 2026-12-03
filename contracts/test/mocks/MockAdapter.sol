// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ILiquidityAdapter} from "../../src/interfaces/ILiquidityAdapter.sol";
import {Types} from "../../src/libraries/Types.sol";
import {MockPool} from "./MockPool.sol";

/// @dev Vault から delegatecall される。PoolInfo.pool の MockPool を操作する
contract MockAdapter is ILiquidityAdapter {
    function swap(Types.PoolInfo calldata pool, address tokenIn, uint256 amountIn, uint256 minAmountOut)
        external
        returns (uint256)
    {
        IERC20(tokenIn).approve(pool.pool, amountIn);
        return MockPool(pool.pool).swap(tokenIn, amountIn, minAmountOut);
    }

    function mint(Types.PoolInfo calldata pool, Types.MintParams calldata p)
        external
        returns (uint256 tokenId, uint128 liquidity, uint256 used0, uint256 used1)
    {
        IERC20(pool.token0).approve(pool.pool, p.amount0Desired);
        IERC20(pool.token1).approve(pool.pool, p.amount1Desired);
        tokenId = MockPool(pool.pool).mint(p.amount0Desired, p.amount1Desired);
        return (tokenId, uint128(p.amount0Desired + p.amount1Desired), p.amount0Desired, p.amount1Desired);
    }

    function increase(Types.PoolInfo calldata pool, uint256 tokenId, uint256 a0, uint256 a1, uint256, uint256)
        external
        returns (uint128, uint256, uint256)
    {
        IERC20(pool.token0).approve(pool.pool, a0);
        IERC20(pool.token1).approve(pool.pool, a1);
        MockPool(pool.pool).increase(tokenId, a0, a1);
        return (uint128(a0 + a1), a0, a1);
    }

    function collectFees(Types.PoolInfo calldata pool, uint256 tokenId) external returns (uint256, uint256) {
        return MockPool(pool.pool).collectFees(tokenId);
    }

    function decreaseAll(Types.PoolInfo calldata pool, uint256 tokenId, uint256 min0, uint256 min1)
        external
        returns (uint256 a0, uint256 a1)
    {
        (a0, a1) = MockPool(pool.pool).decreaseAll(tokenId);
        require(a0 >= min0 && a1 >= min1, "min");
    }
}
