// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IPriceOracle {
    /// @notice 一定時間平均価格での見込み受取額
    function quote(bytes32 poolId, address tokenIn, uint256 amountIn) external view returns (uint256 amountOut);
    /// @notice 現在価格と一定時間平均価格のずれ（bps）
    function deviationBps(bytes32 poolId) external view returns (uint256);
    /// @notice USD 評価額（1e18 = 1 USD）
    function valueUsd(address token, uint256 amount) external view returns (uint256);
}
