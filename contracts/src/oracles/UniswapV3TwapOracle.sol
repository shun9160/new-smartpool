// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IPriceOracle} from "../interfaces/IPriceOracle.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {Types} from "../libraries/Types.sol";

interface IUniswapV3PoolOracle {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0()
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool);
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

/// @title UniswapV3TwapOracle
/// @notice Uniswap V3 プールの一定時間平均価格（TWAP）を使う価格オラクル（仕様書 3.3 / 7.2）
/// @dev Registry.setAddresses で差し替える（owner = タイムロック）。
///      - V3 の許可プールはそのプール自身の TWAP を使う
///      - V4 の許可プールは同じペアの V3 プールを参照プールとして登録して使う（V4 には組み込みのオラクルがないため）
///      - 価格ずれは tick 差で近似する（1 tick ≈ 1 bps）
///      - 使うプールは観測数（observationCardinality）を TWAP 期間に足りるだけ増やしておくこと
contract UniswapV3TwapOracle is IPriceOracle, Ownable2Step {
    uint8 internal constant USD_DECIMALS = 18;

    IRegistry public immutable registry;
    uint32 public twapWindow;

    /// @notice poolId → TWAP に使う V3 プール（V3 では未設定ならプール自身）
    mapping(bytes32 => address) public referencePool;
    /// @notice USD 連動トークン（USDC・USDT・USDG は 1 ドルとみなす）
    mapping(address => bool) public isUsdPegged;
    /// @notice USD 連動でないトークンの換算に使う poolId（相手側が USD 連動トークンであること）
    mapping(address => bytes32) public usdRoute;

    event TwapWindowSet(uint32 window);
    event ReferencePoolSet(bytes32 indexed poolId, address pool);
    event UsdPeggedSet(address indexed token, bool pegged);
    event UsdRouteSet(address indexed token, bytes32 poolId);

    error NoPriceSource(bytes32 poolId);
    error NoUsdRoute(address token);
    error InvalidConfig();

    constructor(address owner_, address registry_, uint32 twapWindow_) Ownable(owner_) {
        registry = IRegistry(registry_);
        _setTwapWindow(twapWindow_);
    }

    // ------------------------------------------------------------------
    // IPriceOracle
    // ------------------------------------------------------------------

    function quote(bytes32 poolId, address tokenIn, uint256 amountIn) public view returns (uint256 amountOut) {
        (address pool, Types.PoolInfo memory info) = _source(poolId);
        address tokenOut;
        if (tokenIn == info.token0) tokenOut = info.token1;
        else if (tokenIn == info.token1) tokenOut = info.token0;
        else revert InvalidConfig();
        amountOut = getQuoteAtTick(meanTick(pool), amountIn, tokenIn, tokenOut);
    }

    function deviationBps(bytes32 poolId) external view returns (uint256) {
        (address pool,) = _source(poolId);
        (, int24 spot,,,,,) = IUniswapV3PoolOracle(pool).slot0();
        int256 diff = int256(spot) - int256(meanTick(pool));
        return uint256(diff < 0 ? -diff : diff);
    }

    function valueUsd(address token, uint256 amount) external view returns (uint256) {
        if (amount == 0) return 0;
        if (isUsdPegged[token]) return _scale(amount, IERC20Metadata(token).decimals());
        bytes32 route = usdRoute[token];
        if (route == bytes32(0)) revert NoUsdRoute(token);
        Types.PoolInfo memory info = registry.getPool(route);
        address stable = info.token0 == token ? info.token1 : info.token0;
        uint256 stableAmount = quote(route, token, amount);
        return _scale(stableAmount, IERC20Metadata(stable).decimals());
    }

    // ------------------------------------------------------------------
    // 計算
    // ------------------------------------------------------------------

    /// @notice 期間平均の tick（負の方向へ丸める。Uniswap OracleLibrary.consult と同じ）
    function meanTick(address pool) public view returns (int24 tick) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = twapWindow;
        secondsAgos[1] = 0;
        (int56[] memory cumulatives,) = IUniswapV3PoolOracle(pool).observe(secondsAgos);
        int56 delta = cumulatives[1] - cumulatives[0];
        int56 window = int56(uint56(twapWindow));
        tick = int24(delta / window);
        if (delta < 0 && (delta % window != 0)) tick--;
    }

    /// @notice tick での価格換算（Uniswap OracleLibrary.getQuoteAtTick の 0.8 版）
    function getQuoteAtTick(int24 tick, uint256 baseAmount, address baseToken, address quoteToken)
        public
        pure
        returns (uint256 quoteAmount)
    {
        uint160 sqrtRatioX96 = TickMath.getSqrtPriceAtTick(tick);
        if (sqrtRatioX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtRatioX96) * sqrtRatioX96;
            quoteAmount = baseToken < quoteToken
                ? FullMath.mulDiv(ratioX192, baseAmount, 1 << 192)
                : FullMath.mulDiv(1 << 192, baseAmount, ratioX192);
        } else {
            uint256 ratioX128 = FullMath.mulDiv(sqrtRatioX96, sqrtRatioX96, 1 << 64);
            quoteAmount = baseToken < quoteToken
                ? FullMath.mulDiv(ratioX128, baseAmount, 1 << 128)
                : FullMath.mulDiv(1 << 128, baseAmount, ratioX128);
        }
    }

    function _source(bytes32 poolId) internal view returns (address pool, Types.PoolInfo memory info) {
        info = registry.getPool(poolId);
        pool = referencePool[poolId];
        if (pool == address(0)) {
            if (info.protocol != Types.Protocol.V3 || info.pool == address(0)) revert NoPriceSource(poolId);
            pool = info.pool;
        }
    }

    function _scale(uint256 amount, uint8 decimals) internal pure returns (uint256) {
        if (decimals == USD_DECIMALS) return amount;
        if (decimals < USD_DECIMALS) return amount * 10 ** (USD_DECIMALS - decimals);
        return amount / 10 ** (decimals - USD_DECIMALS);
    }

    // ------------------------------------------------------------------
    // 管理（owner = タイムロック）
    // ------------------------------------------------------------------

    function setTwapWindow(uint32 window) external onlyOwner {
        _setTwapWindow(window);
    }

    function _setTwapWindow(uint32 window) internal {
        if (window < 60 || window > 1 days) revert InvalidConfig();
        twapWindow = window;
        emit TwapWindowSet(window);
    }

    /// @notice 参照プールは対象プールと同じペアであること
    function setReferencePool(bytes32 poolId, address pool) external onlyOwner {
        if (pool != address(0)) {
            Types.PoolInfo memory info = registry.getPool(poolId);
            if (IUniswapV3PoolOracle(pool).token0() != info.token0 || IUniswapV3PoolOracle(pool).token1() != info.token1)
            {
                revert InvalidConfig();
            }
        }
        referencePool[poolId] = pool;
        emit ReferencePoolSet(poolId, pool);
    }

    function setUsdPegged(address token, bool pegged) external onlyOwner {
        isUsdPegged[token] = pegged;
        emit UsdPeggedSet(token, pegged);
    }

    /// @notice route の相手側トークンは USD 連動であること
    function setUsdRoute(address token, bytes32 poolId) external onlyOwner {
        if (poolId != bytes32(0)) {
            Types.PoolInfo memory info = registry.getPool(poolId);
            address other;
            if (info.token0 == token) other = info.token1;
            else if (info.token1 == token) other = info.token0;
            else revert InvalidConfig();
            if (!isUsdPegged[other]) revert InvalidConfig();
        }
        usdRoute[token] = poolId;
        emit UsdRouteSet(token, poolId);
    }
}
