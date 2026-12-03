// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {MockERC20} from "./MockERC20.sol";

contract MockERC20Decimals is MockERC20 {
    uint8 internal immutable _dec;

    constructor(string memory n, string memory s, uint8 d) MockERC20(n, s) {
        _dec = d;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }
}
