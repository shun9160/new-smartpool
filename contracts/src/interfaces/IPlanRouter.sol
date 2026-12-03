// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Types} from "../libraries/Types.sol";

interface IPlanRouter {
    /// @notice 配分結果の検証。legValues は各 leg に今回入れた額（USD）
    function checkAllocation(Types.AllocationLeg[] calldata legs, uint256[] calldata legValues, uint16 toleranceBps)
        external
        pure;
}
