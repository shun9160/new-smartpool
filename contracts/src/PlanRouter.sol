// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Types} from "./libraries/Types.sol";
import {IPlanRouter} from "./interfaces/IPlanRouter.sol";

/// @title PlanRouter
/// @notice プラン配分の検証ロジック。状態を持たず、Registry で差し替える。
/// @dev 仕様書では「配分どおりにスワップとポジション作成を一括実行」だが、資産を Vault の外へ出さないため
///      実際の資産移動は Vault 内（アダプタへの delegatecall）で行い、本コントラクトは配分結果の検証だけを担う。
contract PlanRouter is IPlanRouter {
    error InvalidAllocation();
    error AllocationOutOfTolerance(uint256 legIndex, uint256 actualBps, uint256 targetBps);

    function hashAllocation(Types.AllocationLeg[] calldata legs) external pure returns (bytes32) {
        return keccak256(abi.encode(legs));
    }

    /// @inheritdoc IPlanRouter
    function checkAllocation(Types.AllocationLeg[] calldata legs, uint256[] calldata legValues, uint16 toleranceBps)
        external
        pure
    {
        if (legs.length == 0 || legs.length != legValues.length) revert InvalidAllocation();
        uint256 weightSum;
        uint256 total;
        for (uint256 i; i < legs.length; ++i) {
            weightSum += legs[i].weightBps;
            total += legValues[i];
        }
        if (weightSum != Types.BPS || total == 0) revert InvalidAllocation();
        for (uint256 i; i < legs.length; ++i) {
            uint256 actual = legValues[i] * Types.BPS / total;
            uint256 target = legs[i].weightBps;
            uint256 diff = actual > target ? actual - target : target - actual;
            if (diff > toleranceBps) revert AllocationOutOfTolerance(i, actual, target);
        }
    }
}
