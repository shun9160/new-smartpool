// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Types} from "./libraries/Types.sol";
import {IRegistry} from "./interfaces/IRegistry.sol";
import {IVaultFactory} from "./interfaces/IVaultFactory.sol";
import {ILiquidityAdapter} from "./interfaces/ILiquidityAdapter.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";
import {IPlanRouter} from "./interfaces/IPlanRouter.sol";
import {IFeeDistributor} from "./interfaces/IFeeDistributor.sol";

/// @title Vault
/// @notice ユーザーごとの資産保管・ポジション管理。実装はビーコン経由で共有される。
/// @dev 不変条件（仕様書 3.6）
///  1. 持ち主以外の誰が何を呼んでも、資産が持ち主以外のアドレスに移ることはない
///     （例外は回収した手数料のうち区分の配分率に基づく持ち主以外の取り分のみ）
///  2. keeper は Registry にないプール・トークンに資産を入れられない
///  3. allocate の結果の配分は持ち主が登録したハッシュの配分と一致する
///  4. 一時停止中、keeper のすべての操作は失敗する
///  5. 出金は keeper や Bot が止まっていても常にできる（withdraw は Registry を参照しない）
///  6. 手数料の配分合計は回収額と一致する（端数は持ち主に戻す）
contract Vault is Initializable, ReentrancyGuard, IERC721Receiver {
    using SafeERC20 for IERC20;

    uint32 public constant MAX_REBALANCE_DELAY = 48 hours;

    address public owner;
    IRegistry public registry;
    IVaultFactory public factory;

    bool public paused;
    Types.Mode public mode;
    uint256 public planId;
    uint256 public planVersion;
    bytes32 public allocationHash;
    Types.Settings internal _settings;

    Types.Position[] internal _positions;
    /// @dev ポジション作成時点の PoolInfo を保存（Registry から外れても解除できるように）
    mapping(bytes32 => Types.PoolInfo) internal _poolCache;

    address[] internal _tokens;
    mapping(address => bool) internal _isTracked;

    /// @notice 複利待ちの持ち主取り分（FeeDistributor から戻ってきた額）
    mapping(address => uint256) public pendingCompound;

    // keeper の日次上限
    uint256 internal _opsDay;
    uint32 internal _opsCount;
    mapping(address => uint256) internal _amountDay;
    mapping(address => uint256) internal _amountUsed;

    event Deposited(address indexed token, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event ModeSet(Types.Mode mode, uint256 planId, uint256 planVersion, bytes32 allocationHash);
    event SettingsUpdated(Types.Settings settings);
    event PositionOpened(uint256 indexed positionId, bytes32 indexed poolId, uint256 tokenId, int24 tickLower, int24 tickUpper, uint256 amount0, uint256 amount1);
    event LiquidityAdded(uint256 indexed positionId, uint256 amount0, uint256 amount1);
    event PositionClosed(uint256 indexed positionId, uint256 amount0, uint256 amount1);
    event Rebalanced(uint256 indexed oldPositionId, uint256 indexed newPositionId, int24 tickLower, int24 tickUpper);
    event Swapped(bytes32 indexed poolId, address indexed tokenIn, uint256 amountIn, uint256 amountOut);
    event FeesCollected(address indexed vault, uint256 indexed positionId, uint256 amount0, uint256 amount1);
    event Compounded(uint256 indexed positionId, uint256 amount0, uint256 amount1);
    event Allocated(bytes32 allocationHash, uint256[] legValues);
    event Paused(address account);
    event Unpaused(address account);
    event FeeDistributionFailed(address indexed token, uint256 amount);

    error NotOwner();
    error NotOperator();
    error VaultPaused();
    error NotWhitelisted();
    error TokenNotAllowed(address token);
    error PoolNotAllowed(bytes32 poolId);
    error InvalidPosition();
    error InvalidSettings();
    error InvalidMode();
    error AllocationMismatch();
    error SlippageTooHigh();
    error PriceDeviationTooHigh();
    error DailyOpsExceeded();
    error DailyAmountExceeded(address token);
    error OracleNotSet();
    error AdapterNotSet();
    error AdapterCallFailed(bytes reason);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev 持ち主または keeper。keeper の場合は一時停止と日次回数をチェックする
    modifier onlyOperator() {
        if (msg.sender != owner) {
            if (!registry.isKeeper(msg.sender)) revert NotOperator();
            if (paused) revert VaultPaused();
            _countOp();
        }
        _;
    }

    constructor() {
        _disableInitializers();
    }

    function initialize(address owner_, address registry_) external initializer {
        owner = owner_;
        registry = IRegistry(registry_);
        factory = IVaultFactory(msg.sender);
        _settings = Types.Settings({
            compound: true,
            rebalanceMode: 0,
            aiRange: false,
            aiSwap: false,
            rangeWidthBps: 600,
            rebalanceDelay: 0
        });
    }

    // =====================================================================
    // views
    // =====================================================================

    function settings() external view returns (Types.Settings memory) {
        return _settings;
    }

    function positionCount() external view returns (uint256) {
        return _positions.length;
    }

    function getPosition(uint256 positionId) external view returns (Types.Position memory) {
        return _positions[positionId];
    }

    function trackedTokens() external view returns (address[] memory) {
        return _tokens;
    }

    // =====================================================================
    // 持ち主: 入出金
    // =====================================================================

    /// @notice 許可トークンを入金する。ホワイトリストから外れた持ち主は入金できない
    function deposit(address token, uint256 amount) external onlyOwner nonReentrant {
        if (!factory.isCreatorAllowed(owner)) revert NotWhitelisted();
        if (!registry.isTokenAllowed(token)) revert TokenNotAllowed(token);
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        _track(token);
        emit Deposited(token, received);
    }

    /// @notice 持ち主のアドレスにだけ送る。送り先は指定できない。一時停止中でも、Registry が壊れていても実行できる
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        _withdraw(token, amount);
    }

    /// @notice 緊急引き出し: 全ポジションを解除して全額を持ち主に送る（1回の取引）
    function closeAndWithdrawAll() external onlyOwner nonReentrant {
        uint256 n = _positions.length;
        for (uint256 i; i < n; ++i) {
            if (_positions[i].active) _closePosition(i, 0, 0, true);
        }
        uint256 m = _tokens.length;
        for (uint256 i; i < m; ++i) {
            address token = _tokens[i];
            uint256 bal = IERC20(token).balanceOf(address(this));
            pendingCompound[token] = 0;
            if (bal > 0) _withdraw(token, bal);
        }
    }

    /// @notice トラッキング外のトークン（誤送金など）を持ち主へ送る
    function rescueToken(address token) external onlyOwner nonReentrant {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) _withdraw(token, bal);
    }

    // =====================================================================
    // 持ち主: 設定
    // =====================================================================

    /// @notice 運用モードとプランを登録する。プランの配分はハッシュで固定し、Registry に公開済みの版と一致させる
    function setMode(Types.Mode mode_, uint256 planId_, uint256 planVersion_, bytes32 allocationHash_)
        external
        onlyOwner
    {
        if (mode_ == Types.Mode.Custom) {
            if (planId_ != 0 || planVersion_ != 0 || allocationHash_ != bytes32(0)) revert InvalidMode();
        } else {
            if (allocationHash_ == bytes32(0) || registry.planHash(planId_, planVersion_) != allocationHash_) {
                revert InvalidMode();
            }
        }
        mode = mode_;
        planId = planId_;
        planVersion = planVersion_;
        allocationHash = allocationHash_;
        emit ModeSet(mode_, planId_, planVersion_, allocationHash_);
    }

    /// @notice カスタム設定。プラン運用中は複利だけ変更できる
    function setSettings(Types.Settings calldata s) external onlyOwner {
        if (s.rangeWidthBps == 0 || s.rebalanceDelay > MAX_REBALANCE_DELAY || s.rebalanceMode > 3) {
            revert InvalidSettings();
        }
        if (mode != Types.Mode.Custom) {
            Types.Settings memory cur = _settings;
            if (
                s.rebalanceMode != cur.rebalanceMode || s.aiRange != cur.aiRange || s.aiSwap != cur.aiSwap
                    || s.rangeWidthBps != cur.rangeWidthBps || s.rebalanceDelay != cur.rebalanceDelay
            ) revert InvalidSettings();
        }
        _settings = s;
        emit SettingsUpdated(s);
    }

    /// @notice 一時停止中は keeper の操作をすべて拒否する。出金はできる
    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    // =====================================================================
    // 持ち主: カスタムのポジション操作
    // =====================================================================

    function openPosition(Types.MintParams calldata p) external onlyOwner nonReentrant returns (uint256 positionId) {
        if (!factory.isCreatorAllowed(owner)) revert NotWhitelisted();
        _checkPool(p.poolId);
        _checkDeviation(p.poolId);
        (positionId,,) = _mint(p);
    }

    function addLiquidity(uint256 positionId, uint256 amount0, uint256 amount1, uint256 min0, uint256 min1)
        external
        onlyOwner
        nonReentrant
    {
        Types.Position storage pos = _activePosition(positionId);
        _checkPool(pos.poolId);
        _checkDeviation(pos.poolId);
        _increase(positionId, amount0, amount1, min0, min1);
    }

    /// @notice ペアを閉じる（手数料回収 → 流動性解除）。資産は Vault に残る
    function closePosition(uint256 positionId, uint256 min0, uint256 min1) external onlyOwner nonReentrant {
        _activePosition(positionId);
        _closePosition(positionId, min0, min1, false);
    }

    // =====================================================================
    // keeper（または持ち主）: 自動運用
    // =====================================================================

    /// @notice プランの配分どおりにスワップとポジション作成を行う
    /// @param legs 登録済みハッシュと一致する配分
    /// @param swaps 事前に行うスワップ
    /// @param actions legs と同じ順の、各ペアへの追加操作
    function allocate(
        Types.AllocationLeg[] calldata legs,
        Types.SwapParams[] calldata swaps,
        Types.LegAction[] calldata actions
    ) external onlyOperator nonReentrant {
        if (mode == Types.Mode.Custom) revert InvalidMode();
        if (keccak256(abi.encode(legs)) != allocationHash) revert AllocationMismatch();
        if (actions.length != legs.length) revert AllocationMismatch();

        for (uint256 i; i < swaps.length; ++i) {
            _swap(swaps[i]);
        }

        IPriceOracle oracle = _oracle();
        uint256[] memory legValues = new uint256[](legs.length);
        for (uint256 i; i < legs.length; ++i) {
            Types.AllocationLeg calldata leg = legs[i];
            Types.LegAction calldata a = actions[i];
            if (a.amount0Desired == 0 && a.amount1Desired == 0) continue;
            _checkPool(leg.poolId);
            _checkDeviation(leg.poolId);
            uint256 used0;
            uint256 used1;
            if (a.positionId == Types.NEW_POSITION) {
                (, used0, used1) = _mint(
                    Types.MintParams({
                        poolId: leg.poolId,
                        tickLower: a.tickLower,
                        tickUpper: a.tickUpper,
                        amount0Desired: a.amount0Desired,
                        amount1Desired: a.amount1Desired,
                        amount0Min: a.amount0Min,
                        amount1Min: a.amount1Min
                    })
                );
            } else {
                if (_activePosition(a.positionId).poolId != leg.poolId) revert AllocationMismatch();
                (used0, used1) = _increase(a.positionId, a.amount0Desired, a.amount1Desired, a.amount0Min, a.amount1Min);
            }
            Types.PoolInfo memory pool = _poolCache[leg.poolId];
            legValues[i] = oracle.valueUsd(pool.token0, used0) + oracle.valueUsd(pool.token1, used1);
        }

        address router = registry.planRouter();
        IPlanRouter(router).checkAllocation(legs, legValues, registry.getLimits().allocationToleranceBps);
        emit Allocated(allocationHash, legValues);
    }

    /// @notice ポジションを置き直す（手数料回収 → 解除 → 必要ならスワップ → 新しい範囲で作成）
    function rebalance(
        uint256 positionId,
        int24 tickLower,
        int24 tickUpper,
        Types.SwapParams calldata swap,
        uint256 amount0Min,
        uint256 amount1Min
    ) external onlyOperator nonReentrant returns (uint256 newPositionId) {
        Types.Position storage pos = _activePosition(positionId);
        bytes32 poolId = pos.poolId;
        _checkPool(poolId);
        _checkDeviation(poolId);

        (uint256 amount0, uint256 amount1) = _closePosition(positionId, 0, 0, false);

        Types.PoolInfo memory pool = _poolCache[poolId];
        if (swap.amountIn > 0) {
            uint256 out = _swap(swap);
            if (swap.tokenIn == pool.token0 && swap.amountIn <= amount0) {
                amount0 -= swap.amountIn;
                if (_poolHas(swap.poolId, pool.token1)) amount1 += out;
            } else if (swap.tokenIn == pool.token1 && swap.amountIn <= amount1) {
                amount1 -= swap.amountIn;
                if (_poolHas(swap.poolId, pool.token0)) amount0 += out;
            } else {
                revert InvalidPosition();
            }
        }

        (newPositionId,,) = _mint(
            Types.MintParams({
                poolId: poolId,
                tickLower: tickLower,
                tickUpper: tickUpper,
                amount0Desired: amount0,
                amount1Desired: amount1,
                amount0Min: amount0Min,
                amount1Min: amount1Min
            })
        );
        emit Rebalanced(positionId, newPositionId, tickLower, tickUpper);
    }

    /// @notice 手数料を回収し FeeDistributor へ渡す
    function collect(uint256 positionId) external onlyOperator nonReentrant {
        _activePosition(positionId);
        _collectAndDistribute(positionId, false);
    }

    /// @notice 持ち主の取り分（複利待ち）を同じポジションに再投資する
    function compound(uint256 positionId) external onlyOperator nonReentrant {
        Types.Position storage pos = _activePosition(positionId);
        _checkPool(pos.poolId);
        _checkDeviation(pos.poolId);
        Types.PoolInfo memory pool = _poolCache[pos.poolId];
        uint256 a0 = pendingCompound[pool.token0];
        uint256 a1 = pendingCompound[pool.token1];
        if (a0 == 0 && a1 == 0) return;
        (uint256 used0, uint256 used1) = _increase(positionId, a0, a1, 0, 0);
        pendingCompound[pool.token0] = a0 - used0;
        pendingCompound[pool.token1] = a1 - used1;
        emit Compounded(positionId, used0, used1);
    }

    // =====================================================================
    // internal
    // =====================================================================

    function _withdraw(address token, uint256 amount) internal {
        IERC20(token).safeTransfer(owner, amount);
        uint256 pc = pendingCompound[token];
        if (pc > 0) {
            uint256 bal = IERC20(token).balanceOf(address(this));
            if (pc > bal) pendingCompound[token] = bal;
        }
        emit Withdrawn(token, amount);
    }

    function _track(address token) internal {
        if (!_isTracked[token]) {
            _isTracked[token] = true;
            _tokens.push(token);
        }
    }

    function _activePosition(uint256 positionId) internal view returns (Types.Position storage pos) {
        if (positionId >= _positions.length) revert InvalidPosition();
        pos = _positions[positionId];
        if (!pos.active) revert InvalidPosition();
    }

    function _checkPool(bytes32 poolId) internal {
        if (!registry.isPoolAllowed(poolId)) revert PoolNotAllowed(poolId);
        _poolCache[poolId] = registry.getPool(poolId);
    }

    function _poolHas(bytes32 poolId, address token) internal view returns (bool) {
        Types.PoolInfo storage p = _poolCache[poolId];
        return p.token0 == token || p.token1 == token;
    }

    function _oracle() internal view returns (IPriceOracle oracle) {
        oracle = IPriceOracle(registry.priceOracle());
        if (address(oracle) == address(0)) revert OracleNotSet();
    }

    /// @dev 現在価格が一定時間平均から上限以上ずれていないこと
    function _checkDeviation(bytes32 poolId) internal view {
        if (_oracle().deviationBps(poolId) > registry.getLimits().maxDeviationBps) revert PriceDeviationTooHigh();
    }

    function _countOp() internal {
        uint256 day = block.timestamp / 1 days;
        if (day != _opsDay) {
            _opsDay = day;
            _opsCount = 0;
        }
        if (++_opsCount > registry.getLimits().maxOpsPerDay) revert DailyOpsExceeded();
    }

    function _countAmount(address token, uint256 amount) internal {
        uint256 day = block.timestamp / 1 days;
        if (_amountDay[token] != day) {
            _amountDay[token] = day;
            _amountUsed[token] = 0;
        }
        uint256 used = _amountUsed[token] + amount;
        if (used > registry.tokenDailyLimit(token)) revert DailyAmountExceeded(token);
        _amountUsed[token] = used;
    }

    function _adapterFor(bytes32 poolId) internal view returns (address adapter) {
        adapter = registry.adapterOf(_poolCache[poolId].protocol);
        if (adapter == address(0)) revert AdapterNotSet();
    }

    function _delegate(address adapter, bytes memory data) internal returns (bytes memory ret) {
        bool ok;
        (ok, ret) = adapter.delegatecall(data);
        if (!ok) revert AdapterCallFailed(ret);
    }

    function _swap(Types.SwapParams calldata s) internal returns (uint256 amountOut) {
        _checkPool(s.poolId);
        _checkDeviation(s.poolId);
        Types.PoolInfo memory pool = _poolCache[s.poolId];
        if (s.tokenIn != pool.token0 && s.tokenIn != pool.token1) revert TokenNotAllowed(s.tokenIn);
        // 最低受取額は一定時間平均価格からのずれが上限以内
        uint256 expected = _oracle().quote(s.poolId, s.tokenIn, s.amountIn);
        uint256 floor = expected * (Types.BPS - registry.getLimits().maxSlippageBps) / Types.BPS;
        if (s.minAmountOut < floor) revert SlippageTooHigh();
        if (msg.sender != owner) _countAmount(s.tokenIn, s.amountIn);

        address tokenOut = s.tokenIn == pool.token0 ? pool.token1 : pool.token0;
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        _delegate(
            _adapterFor(s.poolId),
            abi.encodeCall(ILiquidityAdapter.swap, (pool, s.tokenIn, s.amountIn, s.minAmountOut))
        );
        amountOut = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (amountOut < s.minAmountOut) revert SlippageTooHigh();
        _track(tokenOut);
        emit Swapped(s.poolId, s.tokenIn, s.amountIn, amountOut);
    }

    function _mint(Types.MintParams memory p) internal returns (uint256 positionId, uint256 used0, uint256 used1) {
        if (p.tickLower >= p.tickUpper) revert InvalidPosition();
        address adapter = _adapterFor(p.poolId);
        Types.PoolInfo memory pool = _poolCache[p.poolId];
        bytes memory ret = _delegate(adapter, abi.encodeCall(ILiquidityAdapter.mint, (pool, p)));
        uint256 tokenId;
        (tokenId,, used0, used1) = abi.decode(ret, (uint256, uint128, uint256, uint256));
        positionId = _positions.length;
        _positions.push(
            Types.Position({
                poolId: p.poolId,
                adapter: adapter,
                tokenId: tokenId,
                tickLower: p.tickLower,
                tickUpper: p.tickUpper,
                active: true
            })
        );
        _track(pool.token0);
        _track(pool.token1);
        emit PositionOpened(positionId, p.poolId, tokenId, p.tickLower, p.tickUpper, used0, used1);
    }

    function _increase(uint256 positionId, uint256 a0, uint256 a1, uint256 min0, uint256 min1)
        internal
        returns (uint256 used0, uint256 used1)
    {
        Types.Position storage pos = _positions[positionId];
        Types.PoolInfo memory pool = _poolCache[pos.poolId];
        bytes memory ret = _delegate(
            pos.adapter, abi.encodeCall(ILiquidityAdapter.increase, (pool, pos.tokenId, a0, a1, min0, min1))
        );
        (, used0, used1) = abi.decode(ret, (uint128, uint256, uint256));
        emit LiquidityAdded(positionId, used0, used1);
    }

    /// @dev 手数料を回収し FeeDistributor で配分する。emergency なら配分失敗時も止めない
    function _collectAndDistribute(uint256 positionId, bool emergency) internal {
        Types.Position storage pos = _positions[positionId];
        Types.PoolInfo memory pool = _poolCache[pos.poolId];
        bytes memory ret =
            _delegate(pos.adapter, abi.encodeCall(ILiquidityAdapter.collectFees, (pool, pos.tokenId)));
        (uint256 fee0, uint256 fee1) = abi.decode(ret, (uint256, uint256));
        emit FeesCollected(address(this), positionId, fee0, fee1);
        _distribute(pool.token0, fee0, emergency);
        _distribute(pool.token1, fee1, emergency);
    }

    function _distribute(address token, uint256 amount, bool emergency) internal {
        if (amount == 0) return;
        bool comp = _settings.compound && !emergency;
        address distributor = emergency ? _tryFeeDistributor() : registry.feeDistributor();
        if (distributor == address(0)) {
            if (!emergency) revert InvalidSettings();
            emit FeeDistributionFailed(token, amount);
            return;
        }
        IERC20(token).forceApprove(distributor, amount);
        if (emergency) {
            try IFeeDistributor(distributor).distribute(token, amount, false) {}
            catch {
                emit FeeDistributionFailed(token, amount);
            }
        } else {
            uint256 userAmount = IFeeDistributor(distributor).distribute(token, amount, comp);
            if (comp) pendingCompound[token] += userAmount;
        }
        IERC20(token).forceApprove(distributor, 0);
    }

    function _tryFeeDistributor() internal view returns (address d) {
        try registry.feeDistributor() returns (address x) {
            d = x;
        } catch {}
    }

    function _closePosition(uint256 positionId, uint256 min0, uint256 min1, bool emergency)
        internal
        returns (uint256 amount0, uint256 amount1)
    {
        Types.Position storage pos = _positions[positionId];
        _collectAndDistribute(positionId, emergency);
        Types.PoolInfo memory pool = _poolCache[pos.poolId];
        bytes memory ret =
            _delegate(pos.adapter, abi.encodeCall(ILiquidityAdapter.decreaseAll, (pool, pos.tokenId, min0, min1)));
        (amount0, amount1) = abi.decode(ret, (uint256, uint256));
        pos.active = false;
        emit PositionClosed(positionId, amount0, amount1);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}
