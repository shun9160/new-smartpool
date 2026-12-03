// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Types} from "./libraries/Types.sol";
import {IRegistry} from "./interfaces/IRegistry.sol";
import {IVaultFactory} from "./interfaces/IVaultFactory.sol";
import {IVault} from "./interfaces/IVault.sol";
import {IFeeDistributor} from "./interfaces/IFeeDistributor.sol";

/// @title FeeDistributor
/// @notice 回収した手数料を Vault の区分（一般・VIP・Connector会員）の配分率どおりに分ける
/// @dev 更新可能（UUPS, owner = タイムロック24h）。ユーザー側の更新操作は不要（仕様書 9.4）
contract FeeDistributor is IFeeDistributor, Initializable, OwnableUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    IRegistry public registry;
    IVaultFactory public factory;

    event FeesDistributed(
        address indexed vault,
        address indexed token,
        uint256 totalAmount,
        uint256 userShare,
        address[] recipients,
        uint256[] others
    );

    error NotVault();

    constructor() {
        _disableInitializers();
    }

    function initialize(address owner_, address registry_, address factory_) external initializer {
        __Ownable_init(owner_);
        registry = IRegistry(registry_);
        factory = IVaultFactory(factory_);
    }

    /// @inheritdoc IFeeDistributor
    function distribute(address token, uint256 amount, bool compound) external returns (uint256 userAmount) {
        if (!factory.isVault(msg.sender)) revert NotVault();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);

        Types.CategoryConfig memory cfg = registry.getCategoryConfig(registry.categoryOf(msg.sender));
        uint256[] memory others = new uint256[](cfg.recipients.length);
        uint256 othersTotal;
        for (uint256 i; i < cfg.recipients.length; ++i) {
            uint256 share = amount * cfg.bps[i] / Types.BPS;
            others[i] = share;
            othersTotal += share;
            if (share > 0) IERC20(token).safeTransfer(cfg.recipients[i], share);
        }
        // 端数を含めた残りすべてが持ち主の取り分（不変条件6: 配分合計 = 回収額）
        userAmount = amount - othersTotal;
        if (userAmount > 0) {
            address to = compound ? msg.sender : IVault(msg.sender).owner();
            IERC20(token).safeTransfer(to, userAmount);
        }
        emit FeesDistributed(msg.sender, token, amount, userAmount, cfg.recipients, others);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
