// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "./MockERC20.sol";

/// @dev Uniswap の代わりのテスト用プール。ポジションはトークンをそのまま預かる。スワップは 1:1
contract MockPool {
    struct Pos {
        address owner;
        uint256 amount0;
        uint256 amount1;
        uint256 fees0;
        uint256 fees1;
    }

    address public immutable token0;
    address public immutable token1;
    uint256 public nextId = 1;
    mapping(uint256 => Pos) public positions;

    constructor(address t0, address t1) {
        token0 = t0;
        token1 = t1;
    }

    function mint(uint256 a0, uint256 a1) external returns (uint256 id) {
        id = nextId++;
        IERC20(token0).transferFrom(msg.sender, address(this), a0);
        IERC20(token1).transferFrom(msg.sender, address(this), a1);
        positions[id] = Pos(msg.sender, a0, a1, 0, 0);
    }

    function increase(uint256 id, uint256 a0, uint256 a1) external {
        Pos storage p = positions[id];
        require(p.owner == msg.sender, "not owner");
        IERC20(token0).transferFrom(msg.sender, address(this), a0);
        IERC20(token1).transferFrom(msg.sender, address(this), a1);
        p.amount0 += a0;
        p.amount1 += a1;
    }

    /// @dev テスト用: 手数料を発生させる
    function accrue(uint256 id, uint256 f0, uint256 f1) external {
        Pos storage p = positions[id];
        if (p.owner == address(0)) return;
        MockERC20(token0).mint(address(this), f0);
        MockERC20(token1).mint(address(this), f1);
        p.fees0 += f0;
        p.fees1 += f1;
    }

    function collectFees(uint256 id) external returns (uint256 f0, uint256 f1) {
        Pos storage p = positions[id];
        require(p.owner == msg.sender, "not owner");
        (f0, f1) = (p.fees0, p.fees1);
        p.fees0 = 0;
        p.fees1 = 0;
        IERC20(token0).transfer(msg.sender, f0);
        IERC20(token1).transfer(msg.sender, f1);
    }

    function decreaseAll(uint256 id) external returns (uint256 a0, uint256 a1) {
        Pos storage p = positions[id];
        require(p.owner == msg.sender, "not owner");
        (a0, a1) = (p.amount0, p.amount1);
        delete positions[id];
        IERC20(token0).transfer(msg.sender, a0);
        IERC20(token1).transfer(msg.sender, a1);
    }

    function swap(address tokenIn, uint256 amountIn, uint256 minOut) external returns (uint256 out) {
        address tokenOut = tokenIn == token0 ? token1 : token0;
        IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        out = amountIn;
        require(out >= minOut, "slippage");
        MockERC20(tokenOut).mint(address(this), out); // 流動性は無限とみなす
        IERC20(tokenOut).transfer(msg.sender, out);
    }
}
