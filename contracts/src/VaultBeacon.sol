// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";

/// @title VaultBeacon
/// @notice 全 Vault が参照する実装コードの置き場所。owner = タイムロック（24h）
contract VaultBeacon is UpgradeableBeacon {
    constructor(address implementation_, address owner_) UpgradeableBeacon(implementation_, owner_) {}
}
