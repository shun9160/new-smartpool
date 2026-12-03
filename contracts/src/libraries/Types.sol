// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @notice SmartPool V2 共通の型
library Types {
    enum Protocol {
        V3,
        V4
    }

    /// @dev Custom = カスタム、PlanDiversified = おまかせ分散、PlanPair = ペア別おまかせ
    enum Mode {
        Custom,
        PlanDiversified,
        PlanPair
    }

    /// @notice Registry に登録する許可プール
    /// @dev V3: pool にプールアドレス、poolId = bytes32(uint256(uint160(pool)))
    ///      V4: hooks まで含めた PoolKey、poolId = keccak256(abi.encode(PoolKey))
    struct PoolInfo {
        Protocol protocol;
        address token0;
        address token1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        address pool;
        bool enabled;
    }

    /// @notice Vault の運用設定
    struct Settings {
        bool compound;
        uint8 rebalanceMode; // 0 従来型 / 1 スマートレンジ / 2 スマートスワップ / 3 スワップなし
        bool aiRange;
        bool aiSwap;
        uint16 rangeWidthBps;
        uint32 rebalanceDelay; // 秒, 0〜48h
    }

    /// @notice プラン配分の1ペア分。allocationHash = keccak256(abi.encode(AllocationLeg[]))
    struct AllocationLeg {
        bytes32 poolId;
        uint16 weightBps;
        uint16 rangeWidthBps;
    }

    /// @notice allocate で各 leg に対して行う操作（legs と同じ順・同じ長さ）
    /// @dev positionId = NEW_POSITION なら新規作成、それ以外は既存ポジションへの追加
    struct LegAction {
        uint256 positionId;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
    }

    struct SwapParams {
        bytes32 poolId;
        address tokenIn;
        uint256 amountIn;
        uint256 minAmountOut;
    }

    struct MintParams {
        bytes32 poolId;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
    }

    struct Position {
        bytes32 poolId;
        address adapter; // 作成時点のアダプタを固定（Registry が変わっても解除できるように）
        uint256 tokenId;
        int24 tickLower;
        int24 tickUpper;
        bool active;
    }

    /// @notice keeper 操作の上限値
    struct Limits {
        uint16 maxSlippageBps;
        uint16 maxDeviationBps;
        uint16 allocationToleranceBps;
        uint32 maxOpsPerDay;
    }

    /// @notice 区分ごとの手数料配分（持ち主以外）。持ち主の取り分 = 残り全部
    struct CategoryConfig {
        address[] recipients;
        uint16[] bps;
    }

    uint256 internal constant NEW_POSITION = type(uint256).max;
    uint256 internal constant BPS = 10_000;
}
