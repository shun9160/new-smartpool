// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @dev observe / slot0 だけを持つテスト用 V3 プール。累積 tick = meanTick × 時刻
contract MockV3Pool {
    address public token0;
    address public token1;
    int24 public spotTick;
    int24 public meanTickValue;

    constructor(address t0, address t1) {
        token0 = t0;
        token1 = t1;
    }

    function setTicks(int24 spot, int24 mean) external {
        spotTick = spot;
        meanTickValue = mean;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, spotTick, 0, 1, 1, 0, true);
    }

    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](secondsAgos.length);
        s = new uint160[](secondsAgos.length);
        for (uint256 i; i < secondsAgos.length; ++i) {
            c[i] = int56(meanTickValue) * int56(uint56(block.timestamp - secondsAgos[i]));
        }
    }
}
