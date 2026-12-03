// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IFeeDistributor {
    /// @notice 呼び出し元 Vault から amount を受け取り区分の配分率で分ける。持ち主の取り分を返す。
    /// @param compound true なら持ち主の取り分を Vault に戻し、false なら持ち主に送る
    function distribute(address token, uint256 amount, bool compound) external returns (uint256 userAmount);
}
