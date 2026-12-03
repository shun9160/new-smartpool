// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Registry} from "../src/Registry.sol";
import {Vault} from "../src/Vault.sol";
import {VaultBeacon} from "../src/VaultBeacon.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {FeeDistributor} from "../src/FeeDistributor.sol";
import {PlanRouter} from "../src/PlanRouter.sol";
import {UniswapV3Adapter} from "../src/adapters/UniswapV3Adapter.sol";
import {UniswapV3TwapOracle} from "../src/oracles/UniswapV3TwapOracle.sol";
import {Types} from "../src/libraries/Types.sol";

/// @notice デプロイ後、管理権限は Safe とタイムロックにだけ残る（仕様書 11.2）
/// 環境変数: SAFE, WHITELIST_MANAGER, CATEGORY_MANAGER, V3_POSITION_MANAGER, V3_SWAP_ROUTER
/// 許可プール・トークン・keeper・オラクルの価格経路はデプロイ後にタイムロック経由で登録する
contract Deploy is Script {
    uint256 internal constant TIMELOCK_DELAY = 24 hours;

    function run() external {
        address safe = vm.envAddress("SAFE");
        address whitelistManager = vm.envAddress("WHITELIST_MANAGER");
        address categoryManager = vm.envAddress("CATEGORY_MANAGER");
        address deployer = msg.sender;

        vm.startBroadcast();

        address[] memory proposers = new address[](1);
        proposers[0] = safe;
        address[] memory executors = new address[](1);
        executors[0] = address(0); // 待機時間の経過後は誰でも実行できる
        TimelockController timelock = new TimelockController(TIMELOCK_DELAY, proposers, executors, address(0));

        Types.Limits memory limits =
            Types.Limits({maxSlippageBps: 100, maxDeviationBps: 200, allocationToleranceBps: 200, maxOpsPerDay: 24});
        // 初期設定のため一時的に deployer を owner にし、最後にタイムロックへ移す
        Registry registry = Registry(
            address(new ERC1967Proxy(address(new Registry()), abi.encodeCall(Registry.initialize, (deployer, safe, limits))))
        );
        VaultBeacon beacon = new VaultBeacon(address(new Vault()), address(timelock));
        VaultFactory factory = VaultFactory(
            address(
                new ERC1967Proxy(
                    address(new VaultFactory()),
                    abi.encodeCall(VaultFactory.initialize, (safe, address(beacon), address(registry), whitelistManager))
                )
            )
        );
        FeeDistributor distributor = FeeDistributor(
            address(
                new ERC1967Proxy(
                    address(new FeeDistributor()),
                    abi.encodeCall(FeeDistributor.initialize, (address(timelock), address(registry), address(factory)))
                )
            )
        );
        PlanRouter router = new PlanRouter();
        UniswapV3Adapter v3 =
            new UniswapV3Adapter(vm.envAddress("V3_POSITION_MANAGER"), vm.envAddress("V3_SWAP_ROUTER"));

        UniswapV3TwapOracle oracle = new UniswapV3TwapOracle(address(timelock), address(registry), 1800);

        registry.setAddresses(address(oracle), address(router), address(distributor));
        registry.setAdapter(Types.Protocol.V3, address(v3));
        registry.setCategoryManager(categoryManager);
        registry.transferOwnership(address(timelock));

        vm.stopBroadcast();

        // 開発者の鍵に権限が残っていないことを確認
        require(registry.owner() == address(timelock), "registry owner");
        require(beacon.owner() == address(timelock), "beacon owner");
        require(factory.owner() == safe, "factory owner");
        require(distributor.owner() == address(timelock), "distributor owner");
        require(oracle.owner() == address(timelock), "oracle owner");
        require(!timelock.hasRole(timelock.DEFAULT_ADMIN_ROLE(), deployer), "timelock admin");

        console2.log("Timelock", address(timelock));
        console2.log("Registry", address(registry));
        console2.log("VaultBeacon", address(beacon));
        console2.log("VaultFactory", address(factory));
        console2.log("FeeDistributor", address(distributor));
        console2.log("PlanRouter", address(router));
        console2.log("UniswapV3Adapter", address(v3));
        console2.log("UniswapV3TwapOracle", address(oracle));
    }
}
