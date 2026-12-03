// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Fixture} from "./utils/Fixture.sol";
import {Vault} from "../src/Vault.sol";
import {Types} from "../src/libraries/Types.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockPool} from "./mocks/MockPool.sol";

/// @dev ランダムな操作列を投げるハンドラ
contract Handler is Test {
    Vault internal vault;
    MockERC20 internal tokenA;
    MockERC20 internal tokenB;
    MockPool internal pool1;
    bytes32 internal pool1Id;
    address internal user;
    address internal keeper;
    address internal attacker;

    bool public keeperSucceededWhilePaused;
    bool public withdrawFailed;
    uint256 public totalFeesA;

    constructor(
        Vault vault_,
        MockERC20 a,
        MockERC20 b,
        MockPool p1,
        bytes32 p1Id,
        address user_,
        address keeper_,
        address attacker_
    ) {
        vault = vault_;
        tokenA = a;
        tokenB = b;
        pool1 = p1;
        pool1Id = p1Id;
        user = user_;
        keeper = keeper_;
        attacker = attacker_;
    }

    function _anyPosition(uint256 seed) internal view returns (uint256) {
        uint256 n = vault.positionCount();
        return n == 0 ? 0 : seed % n;
    }

    // ---- 持ち主 ----
    function deposit(uint96 a, uint96 b) external {
        a = uint96(bound(a, 0, 1000e18));
        b = uint96(bound(b, 0, 1000e18));
        vm.startPrank(user);
        if (a > 0) vault.deposit(address(tokenA), a);
        if (b > 0) vault.deposit(address(tokenB), b);
        vm.stopPrank();
    }

    function open(uint96 a, uint96 b) external {
        uint256 balA = tokenA.balanceOf(address(vault));
        uint256 balB = tokenB.balanceOf(address(vault));
        if (balA == 0 || balB == 0) return;
        a = uint96(bound(a, 1, balA));
        b = uint96(bound(b, 1, balB));
        vm.prank(user);
        vault.openPosition(
            Types.MintParams({poolId: pool1Id, tickLower: -600, tickUpper: 600, amount0Desired: a, amount1Desired: b, amount0Min: 0, amount1Min: 0})
        );
    }

    function withdraw(uint96 amt) external {
        uint256 bal = tokenA.balanceOf(address(vault));
        if (bal == 0) return;
        amt = uint96(bound(amt, 1, bal));
        vm.prank(user);
        try vault.withdraw(address(tokenA), amt) {}
        catch {
            withdrawFailed = true;
        }
    }

    function togglePause(bool p) external {
        vm.prank(user);
        if (p) vault.pause();
        else vault.unpause();
    }

    function setCompound(bool c) external {
        vm.prank(user);
        vault.setSettings(Types.Settings({compound: c, rebalanceMode: 0, aiRange: false, aiSwap: false, rangeWidthBps: 600, rebalanceDelay: 0}));
    }

    // ---- 外部要因 ----
    function accrue(uint256 seed, uint64 f) external {
        uint256 n = vault.positionCount();
        if (n == 0) return;
        Types.Position memory p = vault.getPosition(seed % n);
        if (!p.active) return;
        pool1.accrue(p.tokenId, f, f);
        totalFeesA += f;
    }

    // ---- keeper ----
    function keeperCollect(uint256 seed) external {
        bool wasPaused = vault.paused();
        vm.prank(keeper);
        try vault.collect(_anyPosition(seed)) {
            if (wasPaused) keeperSucceededWhilePaused = true;
        } catch {}
    }

    function keeperCompound(uint256 seed) external {
        bool wasPaused = vault.paused();
        vm.prank(keeper);
        try vault.compound(_anyPosition(seed)) {
            if (wasPaused) keeperSucceededWhilePaused = true;
        } catch {}
    }

    function keeperRebalance(uint256 seed, int24 lower, uint96 swapAmt, bool zeroForOne) external {
        lower = int24(bound(lower, -10000, 9000));
        bool wasPaused = vault.paused();
        Types.SwapParams memory s;
        if (swapAmt > 0) {
            s = Types.SwapParams({
                poolId: pool1Id,
                tokenIn: zeroForOne ? address(tokenA) : address(tokenB),
                amountIn: bound(swapAmt, 1, 100e18),
                minAmountOut: 0
            });
            s.minAmountOut = s.amountIn;
        }
        vm.prank(keeper);
        try vault.rebalance(_anyPosition(seed), lower, lower + 600, s, 0, 0) {
            if (wasPaused) keeperSucceededWhilePaused = true;
        } catch {}
    }

    // ---- 攻撃者: 何を呼んでも資産を持ち出せないこと ----
    function attackerWithdraw(uint96 amt) external {
        vm.prank(attacker);
        try vault.withdraw(address(tokenA), amt) {} catch {}
    }

    function attackerEmergency() external {
        vm.prank(attacker);
        try vault.closeAndWithdrawAll() {} catch {}
    }

    function attackerClose(uint256 seed) external {
        vm.prank(attacker);
        try vault.closePosition(_anyPosition(seed), 0, 0) {} catch {}
    }

    function attackerRebalance(uint256 seed) external {
        Types.SwapParams memory s;
        vm.prank(attacker);
        try vault.rebalance(_anyPosition(seed), -60, 60, s, 0, 0) {} catch {}
    }

    function keeperWithdrawAttempt(uint96 amt) external {
        vm.prank(keeper);
        try vault.withdraw(address(tokenA), amt) {} catch {}
        vm.prank(keeper);
        try vault.rescueToken(address(tokenA)) {} catch {}
    }
}

contract InvariantTest is Fixture {
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(vault, tokenA, tokenB, pool1, pool1Id, user, keeper, attacker);
        targetContract(address(handler));
    }

    /// 不変条件1: 持ち主以外のアドレスに資産が移らない（配分先は手数料の取り分だけ）
    function invariant_noLeakToNonOwners() public view {
        assertEq(tokenA.balanceOf(attacker), 0);
        assertEq(tokenB.balanceOf(attacker), 0);
        assertEq(tokenA.balanceOf(keeper), 0);
        assertEq(tokenB.balanceOf(keeper), 0);
        // 配分先が受け取ったのは手数料の 25% 以下
        uint256 others = tokenA.balanceOf(opsRecipient) + tokenA.balanceOf(agency);
        assertLe(others * 10_000, handler.totalFeesA() * (OPS_BPS + AGENCY_BPS));
    }

    /// 全トークンは持ち主・Vault・プール・配分先のどこかにある
    function invariant_conservation() public view {
        uint256 sum = tokenA.balanceOf(user) + tokenA.balanceOf(address(vault)) + tokenA.balanceOf(address(pool1))
            + tokenA.balanceOf(address(pool2)) + tokenA.balanceOf(opsRecipient) + tokenA.balanceOf(agency);
        assertEq(sum, tokenA.totalSupply());
    }

    /// 不変条件4: 一時停止中、keeper のすべての操作は失敗する
    function invariant_pausedBlocksKeeper() public view {
        assertFalse(handler.keeperSucceededWhilePaused());
    }

    /// 不変条件5: 出金は常にできる
    function invariant_withdrawAlwaysWorks() public view {
        assertFalse(handler.withdrawFailed());
    }

    /// 複利待ちの額が Vault 残高を超えない
    function invariant_pendingCompoundBacked() public view {
        assertLe(vault.pendingCompound(address(tokenA)), tokenA.balanceOf(address(vault)));
        assertLe(vault.pendingCompound(address(tokenB)), tokenB.balanceOf(address(vault)));
    }
}
