// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Registry} from "../src/Registry.sol";
import {UniswapV3TwapOracle} from "../src/oracles/UniswapV3TwapOracle.sol";
import {Types} from "../src/libraries/Types.sol";
import {MockERC20Decimals} from "./mocks/MockERC20Decimals.sol";
import {MockV3Pool} from "./mocks/MockV3Pool.sol";

contract OracleTest is Test {
    address internal timelock = makeAddr("timelock");
    Registry internal registry;
    UniswapV3TwapOracle internal oracle;
    MockERC20Decimals internal weth;
    MockERC20Decimals internal usdc;
    MockV3Pool internal pool;
    bytes32 internal poolId;
    bool internal wethIsToken0;
    /// WETH = 3000 USDC（token0 = WETH のときの tick）
    int24 internal constant TICK_3000 = -196257;

    function setUp() public {
        vm.warp(1_800_000_000);
        weth = new MockERC20Decimals("WETH", "WETH", 18);
        usdc = new MockERC20Decimals("USDC", "USDC", 6);
        wethIsToken0 = address(weth) < address(usdc);
        (address t0, address t1) = wethIsToken0 ? (address(weth), address(usdc)) : (address(usdc), address(weth));
        pool = new MockV3Pool(t0, t1);
        int24 tick = wethIsToken0 ? TICK_3000 : -TICK_3000;
        pool.setTicks(tick, tick);
        poolId = bytes32(uint256(uint160(address(pool))));

        Types.Limits memory limits =
            Types.Limits({maxSlippageBps: 100, maxDeviationBps: 200, allocationToleranceBps: 200, maxOpsPerDay: 50});
        registry = Registry(
            address(
                new ERC1967Proxy(
                    address(new Registry()), abi.encodeCall(Registry.initialize, (timelock, timelock, limits))
                )
            )
        );
        vm.startPrank(timelock);
        registry.setPool(
            poolId,
            Types.PoolInfo({
                protocol: Types.Protocol.V3,
                token0: t0,
                token1: t1,
                fee: 500,
                tickSpacing: 10,
                hooks: address(0),
                pool: address(pool),
                enabled: true
            })
        );
        oracle = new UniswapV3TwapOracle(timelock, address(registry), 1800);
        oracle.setUsdPegged(address(usdc), true);
        oracle.setUsdRoute(address(weth), poolId);
        vm.stopPrank();
    }

    function test_quoteAtTwap() public view {
        uint256 out = oracle.quote(poolId, address(weth), 1e18);
        assertApproxEqRel(out, 3000e6, 1e14); // 0.01%
        uint256 back = oracle.quote(poolId, address(usdc), 3000e6);
        assertApproxEqRel(back, 1e18, 1e14);
    }

    function test_valueUsd() public view {
        assertEq(oracle.valueUsd(address(usdc), 12_340_000), 12.34e18);
        assertApproxEqRel(oracle.valueUsd(address(weth), 2e18), 6000e18, 1e14);
        assertEq(oracle.valueUsd(address(weth), 0), 0);
    }

    function test_deviation() public {
        int24 mean = wethIsToken0 ? TICK_3000 : -TICK_3000;
        pool.setTicks(mean + 150, mean);
        assertEq(oracle.deviationBps(poolId), 150);
        pool.setTicks(mean - 250, mean);
        assertEq(oracle.deviationBps(poolId), 250);
    }

    function test_meanTickSign() public {
        pool.setTicks(-5, -5);
        assertEq(oracle.meanTick(address(pool)), -5);
        pool.setTicks(7, 7);
        assertEq(oracle.meanTick(address(pool)), 7);
    }

    function test_unknownTokenHasNoRoute() public {
        MockERC20Decimals other = new MockERC20Decimals("X", "X", 18);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3TwapOracle.NoUsdRoute.selector, address(other)));
        oracle.valueUsd(address(other), 1);
    }

    function test_v4PoolNeedsReferencePool() public {
        (address t0, address t1) = (pool.token0(), pool.token1());
        bytes32 v4Id = keccak256(abi.encode(t0, t1, uint24(500), int24(10), address(0)));
        vm.prank(timelock);
        registry.setPool(
            v4Id,
            Types.PoolInfo({
                protocol: Types.Protocol.V4,
                token0: t0,
                token1: t1,
                fee: 500,
                tickSpacing: 10,
                hooks: address(0),
                pool: address(0),
                enabled: true
            })
        );
        vm.expectRevert(abi.encodeWithSelector(UniswapV3TwapOracle.NoPriceSource.selector, v4Id));
        oracle.quote(v4Id, address(weth), 1e18);

        vm.prank(timelock);
        oracle.setReferencePool(v4Id, address(pool));
        assertApproxEqRel(oracle.quote(v4Id, address(weth), 1e18), 3000e6, 1e14);
    }

    function test_referencePoolMustMatchPair() public {
        MockV3Pool wrong = new MockV3Pool(address(1), address(2));
        vm.prank(timelock);
        vm.expectRevert(UniswapV3TwapOracle.InvalidConfig.selector);
        oracle.setReferencePool(poolId, address(wrong));
    }

    function test_usdRouteRequiresPeggedCounterToken() public {
        vm.startPrank(timelock);
        oracle.setUsdPegged(address(usdc), false);
        vm.expectRevert(UniswapV3TwapOracle.InvalidConfig.selector);
        oracle.setUsdRoute(address(weth), poolId);
        vm.stopPrank();
    }

    function test_onlyOwnerConfigures() public {
        vm.expectRevert();
        oracle.setUsdPegged(address(weth), true);
    }
}
