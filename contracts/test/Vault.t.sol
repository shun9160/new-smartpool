// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Fixture} from "./utils/Fixture.sol";
import {Vault} from "../src/Vault.sol";
import {Registry} from "../src/Registry.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {FeeDistributor} from "../src/FeeDistributor.sol";
import {PlanRouter} from "../src/PlanRouter.sol";
import {Types} from "../src/libraries/Types.sol";
import {MockPool} from "./mocks/MockPool.sol";

contract VaultTest is Fixture {
    // ------------------------------------------------------------------
    // 入出金
    // ------------------------------------------------------------------

    function test_depositAndWithdraw() public {
        _deposit(100e18, 50e18);
        assertEq(tokenA.balanceOf(address(vault)), 100e18);
        uint256 before = tokenA.balanceOf(user);
        vm.prank(user);
        vault.withdraw(address(tokenA), 40e18);
        assertEq(tokenA.balanceOf(user), before + 40e18);
        assertEq(tokenA.balanceOf(address(vault)), 60e18);
    }

    function test_depositRejectsDisallowedToken() public {
        tokenC.mint(user, 1e18);
        vm.startPrank(user);
        tokenC.approve(address(vault), 1e18);
        vm.expectRevert(abi.encodeWithSelector(Vault.TokenNotAllowed.selector, address(tokenC)));
        vault.deposit(address(tokenC), 1e18);
        vm.stopPrank();
    }

    function test_onlyOwnerCanWithdraw() public {
        _deposit(100e18, 0);
        vm.prank(keeper);
        vm.expectRevert(Vault.NotOwner.selector);
        vault.withdraw(address(tokenA), 1);
        vm.prank(attacker);
        vm.expectRevert(Vault.NotOwner.selector);
        vault.withdraw(address(tokenA), 1);
        vm.prank(attacker);
        vm.expectRevert(Vault.NotOwner.selector);
        vault.closeAndWithdrawAll();
    }

    function test_onlyWhitelistedCanCreateVault() public {
        vm.prank(attacker);
        vm.expectRevert(VaultFactory.NotWhitelisted.selector);
        factory.createVault();
    }

    /// 9.1-3: 制限措置で削除されたら新規作成と入金はできないが、出金と緊急引き出しはできる
    function test_removedFromWhitelist_canStillWithdraw() public {
        _deposit(100e18, 100e18);
        _openPosition(pool1Id, 50e18, 50e18);
        vm.prank(whitelistManager);
        factory.setCreatorAllowed(user, false);

        vm.startPrank(user);
        vm.expectRevert(Vault.NotWhitelisted.selector);
        vault.deposit(address(tokenA), 1e18);
        vm.expectRevert(VaultFactory.NotWhitelisted.selector);
        factory.createVault();
        vault.withdraw(address(tokenA), 10e18);
        vault.closeAndWithdrawAll();
        vm.stopPrank();
        assertEq(tokenA.balanceOf(user), 1_000_000e18);
        assertEq(tokenB.balanceOf(user), 1_000_000e18);
    }

    /// 不変条件5: keeper が止められても、オラクル・アダプタ・配分先が外されても出金できる
    function test_withdrawWorksWhenInfrastructureIsDown() public {
        _deposit(100e18, 100e18);
        _openPosition(pool1Id, 50e18, 50e18);
        pool1.accrue(1, 1e18, 1e18);

        vm.prank(safe);
        registry.revokeKeeper(keeper);
        vm.startPrank(timelock);
        registry.setAddresses(address(0), address(0), address(0));
        registry.setAdapter(Types.Protocol.V3, address(0));
        registry.setPool(pool1Id, _disabled(pool1));
        vm.stopPrank();

        vm.prank(user);
        vault.closeAndWithdrawAll();
        // 配分先が無いので手数料も全額持ち主へ
        assertEq(tokenA.balanceOf(user), 1_000_000e18 + 1e18);
        assertEq(tokenA.balanceOf(address(vault)), 0);
        assertEq(tokenB.balanceOf(address(vault)), 0);
    }

    function _disabled(MockPool p) internal view returns (Types.PoolInfo memory info) {
        info = _poolInfo(p);
        info.enabled = false;
    }

    // ------------------------------------------------------------------
    // 権限
    // ------------------------------------------------------------------

    function test_attackerCannotOperate() public {
        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 50e18, 50e18);
        vm.startPrank(attacker);
        vm.expectRevert(Vault.NotOperator.selector);
        vault.collect(id);
        vm.expectRevert(Vault.NotOperator.selector);
        vault.rebalance(id, -60, 60, _noSwap(), 0, 0);
        vm.expectRevert(Vault.NotOwner.selector);
        vault.openPosition(_mintParams(pool1Id, 1, 1));
        vm.expectRevert(Vault.NotOwner.selector);
        vault.closePosition(id, 0, 0);
        vm.expectRevert(Vault.NotOwner.selector);
        vault.pause();
        vm.stopPrank();
    }

    function test_keeperCannotChangeSettingsOrWithdraw() public {
        vm.startPrank(keeper);
        vm.expectRevert(Vault.NotOwner.selector);
        vault.setMode(Types.Mode.Custom, 0, 0, bytes32(0));
        vm.expectRevert(Vault.NotOwner.selector);
        vault.pause();
        vm.expectRevert(Vault.NotOwner.selector);
        vault.closePosition(0, 0, 0);
        vm.stopPrank();
    }

    function test_revokedKeeperCannotOperate() public {
        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 50e18, 50e18);
        vm.prank(safe);
        registry.revokeKeeper(keeper);
        vm.prank(keeper);
        vm.expectRevert(Vault.NotOperator.selector);
        vault.collect(id);
    }

    function test_onlyGuardianOrOwnerCanRevokeKeeper() public {
        vm.prank(attacker);
        vm.expectRevert(Registry.NotAuthorized.selector);
        registry.revokeKeeper(keeper);
        vm.prank(safe);
        vm.expectRevert(); // Safe は keeper の追加はできない（タイムロック経由のみ）
        registry.setKeeper(attacker, true);
    }

    // ------------------------------------------------------------------
    // 一時停止（不変条件4）
    // ------------------------------------------------------------------

    function test_pauseBlocksKeeperButNotWithdraw() public {
        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 50e18, 50e18);
        vm.prank(user);
        vault.pause();

        vm.startPrank(keeper);
        vm.expectRevert(Vault.VaultPaused.selector);
        vault.collect(id);
        vm.expectRevert(Vault.VaultPaused.selector);
        vault.compound(id);
        vm.expectRevert(Vault.VaultPaused.selector);
        vault.rebalance(id, -60, 60, _noSwap(), 0, 0);
        vm.expectRevert(Vault.VaultPaused.selector);
        vault.allocate(_legs(5000, 5000), new Types.SwapParams[](0), new Types.LegAction[](2));
        vm.stopPrank();

        vm.prank(user);
        vault.withdraw(address(tokenA), 50e18);
    }

    // ------------------------------------------------------------------
    // プランと allocate（不変条件2・3）
    // ------------------------------------------------------------------

    function test_setModeRequiresPublishedPlan() public {
        Types.AllocationLeg[] memory legs = _legs(6000, 4000);
        bytes32 h = keccak256(abi.encode(legs));
        vm.prank(user);
        vm.expectRevert(Vault.InvalidMode.selector);
        vault.setMode(Types.Mode.PlanDiversified, 1, 1, h);
    }

    function test_allocateFollowsPlan() public {
        _deposit(1000e18, 1000e18);
        Types.AllocationLeg[] memory legs = _legs(6000, 4000);
        _selectPlan(legs);
        Types.LegAction[] memory actions = new Types.LegAction[](2);
        actions[0] = _newAction(600e18, 600e18);
        actions[1] = _newAction(400e18, 400e18);
        vm.prank(keeper);
        vault.allocate(legs, new Types.SwapParams[](0), actions);
        assertEq(vault.positionCount(), 2);
        assertEq(tokenA.balanceOf(address(pool1)), 600e18);
        assertEq(tokenA.balanceOf(address(pool2)), 400e18);
    }

    function test_allocateRejectsDifferentLegs() public {
        _deposit(1000e18, 1000e18);
        _selectPlan(_legs(6000, 4000));
        Types.AllocationLeg[] memory other = _legs(5000, 5000);
        Types.LegAction[] memory actions = new Types.LegAction[](2);
        actions[0] = _newAction(500e18, 500e18);
        actions[1] = _newAction(500e18, 500e18);
        vm.prank(keeper);
        vm.expectRevert(Vault.AllocationMismatch.selector);
        vault.allocate(other, new Types.SwapParams[](0), actions);
    }

    function test_allocateRejectsWrongProportion() public {
        _deposit(1000e18, 1000e18);
        Types.AllocationLeg[] memory legs = _legs(6000, 4000);
        _selectPlan(legs);
        Types.LegAction[] memory actions = new Types.LegAction[](2);
        actions[0] = _newAction(900e18, 900e18);
        actions[1] = _newAction(100e18, 100e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(PlanRouter.AllocationOutOfTolerance.selector, 0, 9000, 6000));
        vault.allocate(legs, new Types.SwapParams[](0), actions);
    }

    function test_allocateRejectsDisabledPool() public {
        _deposit(1000e18, 1000e18);
        Types.AllocationLeg[] memory legs = _legs(6000, 4000);
        _selectPlan(legs);
        Types.PoolInfo memory info = _poolInfo(pool2);
        info.enabled = false;
        vm.prank(timelock);
        registry.setPool(pool2Id, info);
        Types.LegAction[] memory actions = new Types.LegAction[](2);
        actions[0] = _newAction(600e18, 600e18);
        actions[1] = _newAction(400e18, 400e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Vault.PoolNotAllowed.selector, pool2Id));
        vault.allocate(legs, new Types.SwapParams[](0), actions);
    }

    function test_keeperSwapRejectsUnregisteredPool() public {
        _deposit(1000e18, 0);
        _selectPlan(_legs(6000, 4000));
        Types.SwapParams[] memory swaps = new Types.SwapParams[](1);
        swaps[0] = Types.SwapParams({poolId: badPoolId, tokenIn: address(tokenA), amountIn: 10e18, minAmountOut: 10e18});
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Vault.PoolNotAllowed.selector, badPoolId));
        vault.allocate(_legs(6000, 4000), swaps, new Types.LegAction[](2));
    }

    function test_swapSlippageAndDeviationChecks() public {
        _deposit(1000e18, 0);
        Types.AllocationLeg[] memory legs = _legs(6000, 4000);
        _selectPlan(legs);
        Types.SwapParams[] memory swaps = new Types.SwapParams[](1);
        // 最大スリッページ 1% を超える最低受取額
        swaps[0] = Types.SwapParams({poolId: pool1Id, tokenIn: address(tokenA), amountIn: 100e18, minAmountOut: 98e18});
        vm.prank(keeper);
        vm.expectRevert(Vault.SlippageTooHigh.selector);
        vault.allocate(legs, swaps, new Types.LegAction[](2));

        swaps[0].minAmountOut = 99e18;
        oracle.setDeviation(pool1Id, 201);
        vm.prank(keeper);
        vm.expectRevert(Vault.PriceDeviationTooHigh.selector);
        vault.allocate(legs, swaps, new Types.LegAction[](2));
    }

    function test_allocateWithSwap() public {
        _deposit(1000e18, 0);
        Types.AllocationLeg[] memory legs = _legs(5000, 5000);
        _selectPlan(legs);
        Types.SwapParams[] memory swaps = new Types.SwapParams[](1);
        swaps[0] = Types.SwapParams({poolId: pool1Id, tokenIn: address(tokenA), amountIn: 500e18, minAmountOut: 500e18});
        Types.LegAction[] memory actions = new Types.LegAction[](2);
        actions[0] = _newAction(250e18, 250e18);
        actions[1] = _newAction(250e18, 250e18);
        vm.prank(keeper);
        vault.allocate(legs, swaps, actions);
        assertEq(tokenA.balanceOf(address(vault)), 0);
        assertEq(tokenB.balanceOf(address(vault)), 0);
    }

    function test_keeperDailyLimits() public {
        _deposit(1000e18, 1000e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        vm.prank(timelock);
        registry.setLimits(Types.Limits({maxSlippageBps: 100, maxDeviationBps: 200, allocationToleranceBps: 200, maxOpsPerDay: 2}));
        vm.startPrank(keeper);
        vault.collect(id);
        vault.collect(id);
        vm.expectRevert(Vault.DailyOpsExceeded.selector);
        vault.collect(id);
        vm.stopPrank();
        vm.warp(block.timestamp + 1 days);
        vm.prank(keeper);
        vault.collect(id);
    }

    function test_keeperDailyAmountLimit() public {
        _deposit(1000e18, 1000e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        vm.prank(timelock);
        registry.setTokenDailyLimit(address(tokenA), 10e18);
        Types.SwapParams memory s =
            Types.SwapParams({poolId: pool1Id, tokenIn: address(tokenA), amountIn: 11e18, minAmountOut: 11e18});
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Vault.DailyAmountExceeded.selector, address(tokenA)));
        vault.rebalance(id, -60, 60, s, 0, 0);
    }

    // ------------------------------------------------------------------
    // リバランス・回収・複利
    // ------------------------------------------------------------------

    function test_rebalance() public {
        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        Types.SwapParams memory s =
            Types.SwapParams({poolId: pool1Id, tokenIn: address(tokenA), amountIn: 50e18, minAmountOut: 50e18});
        vm.prank(keeper);
        uint256 newId = vault.rebalance(id, -120, 1200, s, 0, 0);
        assertFalse(vault.getPosition(id).active);
        Types.Position memory p = vault.getPosition(newId);
        assertTrue(p.active);
        assertEq(p.tickLower, -120);
        (, uint256 a0, uint256 a1,,) = pool1.positions(p.tokenId);
        assertEq(a0, 50e18);
        assertEq(a1, 150e18);
    }

    function test_collectSplitsFeesByCategory() public {
        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        vm.prank(user);
        vault.setSettings(_settings(false));
        pool1.accrue(1, 10e18, 0);
        uint256 before = tokenA.balanceOf(user);
        vm.prank(keeper);
        vault.collect(id);
        assertEq(tokenA.balanceOf(opsRecipient), 2e18);
        assertEq(tokenA.balanceOf(agency), 0.5e18);
        assertEq(tokenA.balanceOf(user) - before, 7.5e18);
    }

    function test_categoryChangeChangesSplit() public {
        address[] memory r = new address[](1);
        r[0] = opsRecipient;
        uint16[] memory b = new uint16[](1);
        b[0] = 1000;
        vm.prank(timelock);
        registry.setCategoryConfig(1, r, b);
        vm.prank(categoryManager);
        registry.setVaultCategory(address(vault), 1);

        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        pool1.accrue(1, 10e18, 0);
        vm.prank(keeper);
        vault.collect(id);
        assertEq(tokenA.balanceOf(opsRecipient), 1e18);
        assertEq(vault.pendingCompound(address(tokenA)), 9e18);
    }

    function test_compoundReinvestsUserShare() public {
        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        pool1.accrue(1, 10e18, 10e18);
        vm.startPrank(keeper);
        vault.collect(id);
        assertEq(vault.pendingCompound(address(tokenA)), 7.5e18);
        vault.compound(id);
        vm.stopPrank();
        (, uint256 a0, uint256 a1,,) = pool1.positions(1);
        assertEq(a0, 107.5e18);
        assertEq(a1, 107.5e18);
        assertEq(vault.pendingCompound(address(tokenA)), 0);
    }

    function test_compoundDoesNotTouchUnallocatedDeposit() public {
        _deposit(1000e18, 1000e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        vm.prank(keeper);
        vault.compound(id); // 複利待ちが無いので何もしない
        (, uint256 a0,,,) = pool1.positions(1);
        assertEq(a0, 100e18);
    }

    function test_emergencyWithdrawClosesEverything() public {
        _deposit(100e18, 100e18);
        _openPosition(pool1Id, 40e18, 40e18);
        _openPosition(pool2Id, 40e18, 40e18);
        pool1.accrue(1, 4e18, 0);
        vm.prank(user);
        vault.closeAndWithdrawAll();
        assertEq(tokenA.balanceOf(address(vault)), 0);
        assertEq(tokenB.balanceOf(address(vault)), 0);
        // 手数料の 25% は配分先へ、残りは持ち主へ
        assertEq(tokenA.balanceOf(user), 1_000_000e18 + 3e18);
        assertEq(tokenA.balanceOf(opsRecipient) + tokenA.balanceOf(agency), 1e18);
        assertFalse(vault.getPosition(0).active);
        assertFalse(vault.getPosition(1).active);
    }

    // ------------------------------------------------------------------
    // 設定
    // ------------------------------------------------------------------

    function test_planVaultCanOnlyChangeCompound() public {
        _selectPlan(_legs(6000, 4000));
        vm.startPrank(user);
        vault.setSettings(_settings(false));
        Types.Settings memory s = _settings(true);
        s.rangeWidthBps = 300;
        vm.expectRevert(Vault.InvalidSettings.selector);
        vault.setSettings(s);
        vm.stopPrank();
    }

    function test_settingsValidation() public {
        Types.Settings memory s = _settings(true);
        s.rebalanceDelay = 49 hours;
        vm.prank(user);
        vm.expectRevert(Vault.InvalidSettings.selector);
        vault.setSettings(s);
    }

    function test_feeRecipientCapEnforced() public {
        address[] memory r = new address[](1);
        r[0] = opsRecipient;
        uint16[] memory b = new uint16[](1);
        b[0] = 5001;
        vm.prank(timelock);
        vm.expectRevert(Registry.InvalidConfig.selector);
        registry.setCategoryConfig(0, r, b);
    }

    function test_distributorOnlyAcceptsVaults() public {
        vm.prank(attacker);
        vm.expectRevert(FeeDistributor.NotVault.selector);
        distributor.distribute(address(tokenA), 1, false);
    }

    function test_publishedPlanIsImmutable() public {
        vm.startPrank(timelock);
        registry.setPlanVersion(7, 1, keccak256("a"));
        vm.expectRevert(Registry.InvalidConfig.selector);
        registry.setPlanVersion(7, 1, keccak256("b"));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // fuzz: 手数料の配分合計は回収額と一致（不変条件6）
    // ------------------------------------------------------------------

    function testFuzz_feeSplitSumsToCollected(uint96 fee, uint16 opsBps, uint16 agencyBps, bool comp) public {
        opsBps = uint16(bound(opsBps, 0, 3000));
        agencyBps = uint16(bound(agencyBps, 0, 2000));
        address[] memory r = new address[](2);
        r[0] = opsRecipient;
        r[1] = agency;
        uint16[] memory b = new uint16[](2);
        b[0] = opsBps;
        b[1] = agencyBps;
        vm.prank(timelock);
        registry.setCategoryConfig(0, r, b);

        _deposit(100e18, 100e18);
        uint256 id = _openPosition(pool1Id, 100e18, 100e18);
        vm.prank(user);
        vault.setSettings(_settings(comp));
        pool1.accrue(1, fee, 0);
        uint256 userBefore = tokenA.balanceOf(user);
        vm.prank(keeper);
        vault.collect(id);
        uint256 toUser = comp ? vault.pendingCompound(address(tokenA)) : tokenA.balanceOf(user) - userBefore;
        assertEq(toUser + tokenA.balanceOf(opsRecipient) + tokenA.balanceOf(agency), fee);
    }

    function _settings(bool comp) internal pure returns (Types.Settings memory) {
        return Types.Settings({
            compound: comp,
            rebalanceMode: 0,
            aiRange: false,
            aiSwap: false,
            rangeWidthBps: 600,
            rebalanceDelay: 0
        });
    }
}
