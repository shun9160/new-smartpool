// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IVaultFactory {
    function isVault(address vault) external view returns (bool);
    function isCreatorAllowed(address account) external view returns (bool);
}
