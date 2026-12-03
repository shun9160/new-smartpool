// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {IRegistry} from "./interfaces/IRegistry.sol";
import {Types} from "./libraries/Types.sol";

/// @title Registry
/// @notice 許可プール・許可トークン・keeper・各種上限値・プラン・手数料区分の登録簿
/// @dev owner = タイムロック（24h）。guardian = Safe（keeper の即時停止のみ）。
///      categoryManager = 連携API用の鍵（Vault 区分の変更のみ。資産は動かせない）
contract Registry is IRegistry, Initializable, OwnableUpgradeable, UUPSUpgradeable {
    /// @notice 持ち主以外の取り分の合計上限（要確認）
    uint16 public constant MAX_OTHERS_BPS = 5_000;
    uint16 public constant MAX_SLIPPAGE_CAP_BPS = 500;

    address public guardian;
    address public categoryManager;

    mapping(address => bool) public isKeeper;
    mapping(address => bool) public isTokenAllowed;
    mapping(bytes32 => Types.PoolInfo) internal _pools;
    mapping(Types.Protocol => address) public adapterOf;
    mapping(address => uint256) public tokenDailyLimit;
    mapping(uint256 => mapping(uint256 => bytes32)) public planHash;
    mapping(address => uint8) public categoryOf;
    mapping(uint8 => Types.CategoryConfig) internal _categories;

    address public priceOracle;
    address public planRouter;
    address public feeDistributor;
    Types.Limits internal _limits;

    event GuardianSet(address guardian);
    event CategoryManagerSet(address manager);
    event KeeperSet(address indexed keeper, bool allowed);
    event TokenSet(address indexed token, bool allowed);
    event PoolSet(bytes32 indexed poolId, Types.PoolInfo info);
    event AdapterSet(Types.Protocol protocol, address adapter);
    event TokenDailyLimitSet(address indexed token, uint256 limit);
    event PlanVersionSet(uint256 indexed planId, uint256 indexed version, bytes32 allocationHash);
    event VaultCategorySet(address indexed vault, uint8 category);
    event CategoryConfigSet(uint8 indexed category, address[] recipients, uint16[] bps);
    event AddressesSet(address priceOracle, address planRouter, address feeDistributor);
    event LimitsSet(Types.Limits limits);

    error NotAuthorized();
    error InvalidConfig();

    constructor() {
        _disableInitializers();
    }

    function initialize(address owner_, address guardian_, Types.Limits calldata limits_) external initializer {
        __Ownable_init(owner_);
        guardian = guardian_;
        _setLimits(limits_);
        emit GuardianSet(guardian_);
    }

    // ---------------------------------------------------------------------
    // views
    // ---------------------------------------------------------------------

    function getPool(bytes32 poolId) external view returns (Types.PoolInfo memory) {
        return _pools[poolId];
    }

    function isPoolAllowed(bytes32 poolId) external view returns (bool) {
        Types.PoolInfo storage p = _pools[poolId];
        return p.enabled && isTokenAllowed[p.token0] && isTokenAllowed[p.token1];
    }

    function getLimits() external view returns (Types.Limits memory) {
        return _limits;
    }

    function getCategoryConfig(uint8 category) external view returns (Types.CategoryConfig memory) {
        return _categories[category];
    }

    // ---------------------------------------------------------------------
    // owner（タイムロック）
    // ---------------------------------------------------------------------

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setCategoryManager(address manager) external onlyOwner {
        categoryManager = manager;
        emit CategoryManagerSet(manager);
    }

    function setKeeper(address keeper, bool allowed) external onlyOwner {
        isKeeper[keeper] = allowed;
        emit KeeperSet(keeper, allowed);
    }

    function setToken(address token, bool allowed) external onlyOwner {
        isTokenAllowed[token] = allowed;
        emit TokenSet(token, allowed);
    }

    function setPool(bytes32 poolId, Types.PoolInfo calldata info) external onlyOwner {
        if (info.token0 == address(0) || info.token0 >= info.token1) revert InvalidConfig();
        if (info.protocol == Types.Protocol.V3) {
            if (poolId != bytes32(uint256(uint160(info.pool)))) revert InvalidConfig();
        } else {
            // V4: poolId は hooks を含む PoolKey のハッシュ
            if (poolId != keccak256(abi.encode(info.token0, info.token1, info.fee, info.tickSpacing, info.hooks))) {
                revert InvalidConfig();
            }
        }
        _pools[poolId] = info;
        emit PoolSet(poolId, info);
    }

    function setAdapter(Types.Protocol protocol, address adapter) external onlyOwner {
        adapterOf[protocol] = adapter;
        emit AdapterSet(protocol, adapter);
    }

    function setTokenDailyLimit(address token, uint256 limit) external onlyOwner {
        tokenDailyLimit[token] = limit;
        emit TokenDailyLimitSet(token, limit);
    }

    /// @notice プラン版の登録。公開後は書き換えない（同じ版の上書きは不可）
    function setPlanVersion(uint256 planId, uint256 version, bytes32 allocationHash) external onlyOwner {
        if (allocationHash == bytes32(0) || planHash[planId][version] != bytes32(0)) revert InvalidConfig();
        planHash[planId][version] = allocationHash;
        emit PlanVersionSet(planId, version, allocationHash);
    }

    function setCategoryConfig(uint8 category, address[] calldata recipients, uint16[] calldata bps)
        external
        onlyOwner
    {
        if (recipients.length != bps.length) revert InvalidConfig();
        uint256 total;
        for (uint256 i; i < bps.length; ++i) {
            if (recipients[i] == address(0)) revert InvalidConfig();
            total += bps[i];
        }
        if (total > MAX_OTHERS_BPS) revert InvalidConfig();
        _categories[category] = Types.CategoryConfig(recipients, bps);
        emit CategoryConfigSet(category, recipients, bps);
    }

    function setAddresses(address priceOracle_, address planRouter_, address feeDistributor_) external onlyOwner {
        priceOracle = priceOracle_;
        planRouter = planRouter_;
        feeDistributor = feeDistributor_;
        emit AddressesSet(priceOracle_, planRouter_, feeDistributor_);
    }

    function setLimits(Types.Limits calldata limits_) external onlyOwner {
        _setLimits(limits_);
    }

    function _setLimits(Types.Limits calldata limits_) internal {
        if (limits_.maxSlippageBps > MAX_SLIPPAGE_CAP_BPS || limits_.allocationToleranceBps > Types.BPS) {
            revert InvalidConfig();
        }
        _limits = limits_;
        emit LimitsSet(limits_);
    }

    // ---------------------------------------------------------------------
    // guardian（Safe）: keeper の即時停止
    // ---------------------------------------------------------------------

    /// @notice keeper の停止は事故時にすぐ止められるよう、待機なしで Safe が実行できる
    function revokeKeeper(address keeper) external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotAuthorized();
        isKeeper[keeper] = false;
        emit KeeperSet(keeper, false);
    }

    // ---------------------------------------------------------------------
    // categoryManager: Vault 区分の変更（連携API PUT /partner/vaults/{id}/category）
    // ---------------------------------------------------------------------

    function setVaultCategory(address vault, uint8 category) external {
        if (msg.sender != categoryManager && msg.sender != owner()) revert NotAuthorized();
        categoryOf[vault] = category;
        emit VaultCategorySet(vault, category);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
