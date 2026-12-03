// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ILiquidityAdapter} from "../interfaces/ILiquidityAdapter.sol";
import {Types} from "../libraries/Types.sol";

interface INonfungiblePositionManager {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    struct IncreaseLiquidityParams {
        uint256 tokenId;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    function mint(MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);

    function increaseLiquidity(IncreaseLiquidityParams calldata params)
        external
        payable
        returns (uint128 liquidity, uint256 amount0, uint256 amount1);

    function decreaseLiquidity(DecreaseLiquidityParams calldata params)
        external
        payable
        returns (uint256 amount0, uint256 amount1);

    function collect(CollectParams calldata params) external payable returns (uint256 amount0, uint256 amount1);

    function burn(uint256 tokenId) external payable;

    function positions(uint256 tokenId)
        external
        view
        returns (
            uint96 nonce,
            address operator,
            address token0,
            address token1,
            uint24 fee,
            int24 tickLower,
            int24 tickUpper,
            uint128 liquidity,
            uint256 feeGrowthInside0LastX128,
            uint256 feeGrowthInside1LastX128,
            uint128 tokensOwed0,
            uint128 tokensOwed1
        );
}

/// @dev SwapRouter02 の exactInputSingle（deadline なし版）
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @title UniswapV3Adapter
/// @notice Vault から delegatecall される Uniswap V3 の操作。受取先は常に address(this)（= Vault）
/// @dev ストレージを持たない（immutable のみ）
contract UniswapV3Adapter is ILiquidityAdapter {
    using SafeERC20 for IERC20;

    INonfungiblePositionManager public immutable positionManager;
    ISwapRouter02 public immutable swapRouter;

    error WrongProtocol();

    constructor(address positionManager_, address swapRouter_) {
        positionManager = INonfungiblePositionManager(positionManager_);
        swapRouter = ISwapRouter02(swapRouter_);
    }

    modifier onlyV3(Types.PoolInfo calldata pool) {
        if (pool.protocol != Types.Protocol.V3) revert WrongProtocol();
        _;
    }

    function swap(Types.PoolInfo calldata pool, address tokenIn, uint256 amountIn, uint256 minAmountOut)
        external
        onlyV3(pool)
        returns (uint256 amountOut)
    {
        address tokenOut = tokenIn == pool.token0 ? pool.token1 : pool.token0;
        IERC20(tokenIn).forceApprove(address(swapRouter), amountIn);
        amountOut = swapRouter.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: pool.fee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minAmountOut,
                sqrtPriceLimitX96: 0
            })
        );
        IERC20(tokenIn).forceApprove(address(swapRouter), 0);
    }

    function mint(Types.PoolInfo calldata pool, Types.MintParams calldata p)
        external
        onlyV3(pool)
        returns (uint256 tokenId, uint128 liquidity, uint256 used0, uint256 used1)
    {
        _approve(pool, p.amount0Desired, p.amount1Desired);
        (tokenId, liquidity, used0, used1) = positionManager.mint(
            INonfungiblePositionManager.MintParams({
                token0: pool.token0,
                token1: pool.token1,
                fee: pool.fee,
                tickLower: p.tickLower,
                tickUpper: p.tickUpper,
                amount0Desired: p.amount0Desired,
                amount1Desired: p.amount1Desired,
                amount0Min: p.amount0Min,
                amount1Min: p.amount1Min,
                recipient: address(this),
                deadline: block.timestamp
            })
        );
        _approve(pool, 0, 0);
    }

    function increase(
        Types.PoolInfo calldata pool,
        uint256 tokenId,
        uint256 amount0Desired,
        uint256 amount1Desired,
        uint256 amount0Min,
        uint256 amount1Min
    ) external onlyV3(pool) returns (uint128 liquidity, uint256 used0, uint256 used1) {
        _approve(pool, amount0Desired, amount1Desired);
        (liquidity, used0, used1) = positionManager.increaseLiquidity(
            INonfungiblePositionManager.IncreaseLiquidityParams({
                tokenId: tokenId,
                amount0Desired: amount0Desired,
                amount1Desired: amount1Desired,
                amount0Min: amount0Min,
                amount1Min: amount1Min,
                deadline: block.timestamp
            })
        );
        _approve(pool, 0, 0);
    }

    /// @dev 流動性を減らしていない状態で collect すると手数料だけが回収される
    function collectFees(Types.PoolInfo calldata pool, uint256 tokenId)
        external
        onlyV3(pool)
        returns (uint256 fee0, uint256 fee1)
    {
        (fee0, fee1) = _collectAll(tokenId);
    }

    function decreaseAll(Types.PoolInfo calldata pool, uint256 tokenId, uint256 amount0Min, uint256 amount1Min)
        external
        onlyV3(pool)
        returns (uint256 amount0, uint256 amount1)
    {
        (,,,,,,, uint128 liquidity,,,,) = positionManager.positions(tokenId);
        if (liquidity > 0) {
            positionManager.decreaseLiquidity(
                INonfungiblePositionManager.DecreaseLiquidityParams({
                    tokenId: tokenId,
                    liquidity: liquidity,
                    amount0Min: amount0Min,
                    amount1Min: amount1Min,
                    deadline: block.timestamp
                })
            );
        }
        (amount0, amount1) = _collectAll(tokenId);
        positionManager.burn(tokenId);
    }

    function _collectAll(uint256 tokenId) internal returns (uint256, uint256) {
        return positionManager.collect(
            INonfungiblePositionManager.CollectParams({
                tokenId: tokenId,
                recipient: address(this),
                amount0Max: type(uint128).max,
                amount1Max: type(uint128).max
            })
        );
    }

    function _approve(Types.PoolInfo calldata pool, uint256 a0, uint256 a1) internal {
        IERC20(pool.token0).forceApprove(address(positionManager), a0);
        IERC20(pool.token1).forceApprove(address(positionManager), a1);
    }
}
