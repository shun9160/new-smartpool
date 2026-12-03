// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {BeaconProxy} from "@openzeppelin/contracts/proxy/beacon/BeaconProxy.sol";
import {IVaultFactory} from "./interfaces/IVaultFactory.sol";
import {Vault} from "./Vault.sol";

/// @title VaultFactory
/// @notice ユーザーごとの Vault を作る。作成できるのは許可済みアドレス（ホワイトリスト）のみ
/// @dev owner = Safe（3人中2人）。whitelistManager = 連携API用の鍵（作成許可の付与・削除のみ、資産は動かせない）
contract VaultFactory is IVaultFactory, Initializable, OwnableUpgradeable, UUPSUpgradeable {
    address public beacon;
    address public registry;
    address public whitelistManager;

    mapping(address => bool) public isCreatorAllowed;
    mapping(address => bool) public isVault;
    mapping(address => address[]) internal _vaultsOf;
    address[] internal _allVaults;

    event VaultCreated(address indexed owner, address indexed vault);
    event CreatorAllowed(address indexed account, bool allowed);
    event WhitelistManagerSet(address manager);

    error NotAuthorized();
    error NotWhitelisted();

    constructor() {
        _disableInitializers();
    }

    function initialize(address owner_, address beacon_, address registry_, address whitelistManager_)
        external
        initializer
    {
        __Ownable_init(owner_);
        beacon = beacon_;
        registry = registry_;
        whitelistManager = whitelistManager_;
        emit WhitelistManagerSet(whitelistManager_);
    }

    function vaultsOf(address account) external view returns (address[] memory) {
        return _vaultsOf[account];
    }

    function vaultCount() external view returns (uint256) {
        return _allVaults.length;
    }

    function vaultAt(uint256 i) external view returns (address) {
        return _allVaults[i];
    }

    function createVault() external returns (address vault) {
        if (!isCreatorAllowed[msg.sender]) revert NotWhitelisted();
        vault = address(new BeaconProxy(beacon, abi.encodeCall(Vault.initialize, (msg.sender, registry))));
        isVault[vault] = true;
        _vaultsOf[msg.sender].push(vault);
        _allVaults.push(vault);
        emit VaultCreated(msg.sender, vault);
    }

    /// @notice ホワイトリストの登録・削除と同期する（連携API PUT/DELETE /partner/whitelist）
    function setCreatorAllowed(address account, bool allowed) external {
        if (msg.sender != whitelistManager && msg.sender != owner()) revert NotAuthorized();
        isCreatorAllowed[account] = allowed;
        emit CreatorAllowed(account, allowed);
    }

    function setCreatorsAllowed(address[] calldata accounts, bool allowed) external {
        if (msg.sender != whitelistManager && msg.sender != owner()) revert NotAuthorized();
        for (uint256 i; i < accounts.length; ++i) {
            isCreatorAllowed[accounts[i]] = allowed;
            emit CreatorAllowed(accounts[i], allowed);
        }
    }

    function setWhitelistManager(address manager) external onlyOwner {
        whitelistManager = manager;
        emit WhitelistManagerSet(manager);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}
}
