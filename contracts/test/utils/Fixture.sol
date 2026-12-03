// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Registry} from "../../src/Registry.sol";
import {Vault} from "../../src/Vault.sol";
import {VaultBeacon} from "../../src/VaultBeacon.sol";
import {VaultFactory} from "../../src/VaultFactory.sol";
import {FeeDistributor} from "../../src/FeeDistributor.sol";
import {PlanRouter} from "../../src/PlanRouter.sol";
import {Types} from "../../src/libraries/Types.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockPool} from "../mocks/MockPool.sol";
import {MockAdapter} from "../mocks/MockAdapter.sol";
import {MockOracle} from "../mocks/MockOracle.sol";

contract Fixture is Test {
    address internal timelock = makeAddr("timelock");
    address internal safe = makeAddr("safe");
    address internal whitelistManager = makeAddr("whitelistManager");
    address internal categoryManager = makeAddr("categoryManager");
    address internal keeper = makeAddr("keeper");
    address internal user = makeAddr("user");
    address internal attacker = makeAddr("attacker");
    address internal opsRecipient = makeAddr("opsSafe");
    address internal agency = makeAddr("agency");

    Registry internal registry;
    VaultBeacon internal beacon;
    VaultFactory internal factory;
    FeeDistributor internal distributor;
    PlanRouter internal router;
    MockOracle internal oracle;
    MockAdapter internal adapter;

    MockERC20 internal tokenA; // token0
    MockERC20 internal tokenB; // token1
    MockERC20 internal tokenC; // 未許可
    MockPool internal pool1;
    MockPool internal pool2;
    MockPool internal badPool; // 未登録
    bytes32 internal pool1Id;
    bytes32 internal pool2Id;
    bytes32 internal badPoolId;

    Vault internal vault;

    uint16 internal constant OPS_BPS = 2000;
    uint16 internal constant AGENCY_BPS = 500;

    function setUp() public virtual {
        MockERC20 x = new MockERC20("Token X", "X");
        MockERC20 y = new MockERC20("Token Y", "Y");
        (tokenA, tokenB) = address(x) < address(y) ? (x, y) : (y, x);
        tokenC = new MockERC20("Token C", "C");

        pool1 = new MockPool(address(tokenA), address(tokenB));
        pool2 = new MockPool(address(tokenA), address(tokenB));
        badPool = new MockPool(address(tokenA), address(tokenB));
        pool1Id = bytes32(uint256(uint160(address(pool1))));
        pool2Id = bytes32(uint256(uint160(address(pool2))));
        badPoolId = bytes32(uint256(uint160(address(badPool))));

        // Registry
        Types.Limits memory limits =
            Types.Limits({maxSlippageBps: 100, maxDeviationBps: 200, allocationToleranceBps: 200, maxOpsPerDay: 50});
        registry = Registry(
            address(
                new ERC1967Proxy(
                    address(new Registry()), abi.encodeCall(Registry.initialize, (timelock, safe, limits))
                )
            )
        );

        // Vault 実装・ビーコン・Factory
        beacon = new VaultBeacon(address(new Vault()), timelock);
        factory = VaultFactory(
            address(
                new ERC1967Proxy(
                    address(new VaultFactory()),
                    abi.encodeCall(VaultFactory.initialize, (safe, address(beacon), address(registry), whitelistManager))
                )
            )
        );
        distributor = FeeDistributor(
            address(
                new ERC1967Proxy(
                    address(new FeeDistributor()),
                    abi.encodeCall(FeeDistributor.initialize, (timelock, address(registry), address(factory)))
                )
            )
        );
        router = new PlanRouter();
        oracle = new MockOracle();
        adapter = new MockAdapter();

        vm.startPrank(timelock);
        registry.setAddresses(address(oracle), address(router), address(distributor));
        registry.setCategoryManager(categoryManager);
        registry.setKeeper(keeper, true);
        registry.setToken(address(tokenA), true);
        registry.setToken(address(tokenB), true);
        registry.setTokenDailyLimit(address(tokenA), 1e30);
        registry.setTokenDailyLimit(address(tokenB), 1e30);
        registry.setAdapter(Types.Protocol.V3, address(adapter));
        registry.setPool(pool1Id, _poolInfo(pool1));
        registry.setPool(pool2Id, _poolInfo(pool2));
        address[] memory recipients = new address[](2);
        recipients[0] = opsRecipient;
        recipients[1] = agency;
        uint16[] memory bps = new uint16[](2);
        bps[0] = OPS_BPS;
        bps[1] = AGENCY_BPS;
        registry.setCategoryConfig(0, recipients, bps);
        vm.stopPrank();

        // ユーザー: ホワイトリスト登録 → Vault 作成 → 入金
        vm.prank(whitelistManager);
        factory.setCreatorAllowed(user, true);
        vm.prank(user);
        vault = Vault(factory.createVault());

        tokenA.mint(user, 1_000_000e18);
        tokenB.mint(user, 1_000_000e18);
        vm.startPrank(user);
        tokenA.approve(address(vault), type(uint256).max);
        tokenB.approve(address(vault), type(uint256).max);
        vm.stopPrank();
    }

    function _poolInfo(MockPool p) internal view returns (Types.PoolInfo memory) {
        return Types.PoolInfo({
            protocol: Types.Protocol.V3,
            token0: address(tokenA),
            token1: address(tokenB),
            fee: 3000,
            tickSpacing: 60,
            hooks: address(0),
            pool: address(p),
            enabled: true
        });
    }

    function _deposit(uint256 a, uint256 b) internal {
        vm.startPrank(user);
        if (a > 0) vault.deposit(address(tokenA), a);
        if (b > 0) vault.deposit(address(tokenB), b);
        vm.stopPrank();
    }

    function _mintParams(bytes32 poolId, uint256 a, uint256 b) internal pure returns (Types.MintParams memory) {
        return Types.MintParams({
            poolId: poolId,
            tickLower: -600,
            tickUpper: 600,
            amount0Desired: a,
            amount1Desired: b,
            amount0Min: 0,
            amount1Min: 0
        });
    }

    function _openPosition(bytes32 poolId, uint256 a, uint256 b) internal returns (uint256 id) {
        vm.prank(user);
        id = vault.openPosition(_mintParams(poolId, a, b));
    }

    function _legs(uint16 w1, uint16 w2) internal view returns (Types.AllocationLeg[] memory legs) {
        legs = new Types.AllocationLeg[](2);
        legs[0] = Types.AllocationLeg({poolId: pool1Id, weightBps: w1, rangeWidthBps: 600});
        legs[1] = Types.AllocationLeg({poolId: pool2Id, weightBps: w2, rangeWidthBps: 300});
    }

    /// @dev プランを Registry に公開し、ユーザーが選択する
    function _selectPlan(Types.AllocationLeg[] memory legs) internal returns (bytes32 h) {
        h = keccak256(abi.encode(legs));
        vm.prank(timelock);
        registry.setPlanVersion(1, 1, h);
        vm.prank(user);
        vault.setMode(Types.Mode.PlanDiversified, 1, 1, h);
    }

    function _newAction(uint256 a, uint256 b) internal pure returns (Types.LegAction memory) {
        return Types.LegAction({
            positionId: Types.NEW_POSITION,
            tickLower: -600,
            tickUpper: 600,
            amount0Desired: a,
            amount1Desired: b,
            amount0Min: 0,
            amount1Min: 0
        });
    }

    function _noSwap() internal pure returns (Types.SwapParams memory s) {}
}
