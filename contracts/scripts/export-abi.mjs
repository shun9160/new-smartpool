// コンパイル済みアーティファクトから ABI を packages/shared/src/abi に書き出す（`as const` 付きで viem の型推論が効く）
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, "..", "packages", "shared", "src", "abi");
const contracts = [
  ["Vault", "src/Vault.sol/Vault.json"],
  ["VaultFactory", "src/VaultFactory.sol/VaultFactory.json"],
  ["Registry", "src/Registry.sol/Registry.json"],
  ["FeeDistributor", "src/FeeDistributor.sol/FeeDistributor.json"],
  ["PlanRouter", "src/PlanRouter.sol/PlanRouter.json"],
  ["UniswapV3TwapOracle", "src/oracles/UniswapV3TwapOracle.sol/UniswapV3TwapOracle.json"],
];

mkdirSync(outDir, { recursive: true });
const index = [];
for (const [name, rel] of contracts) {
  const { abi } = JSON.parse(readFileSync(join(root, "artifacts", rel), "utf8"));
  const varName = name.charAt(0).toLowerCase() + name.slice(1) + "Abi";
  writeFileSync(
    join(outDir, `${name}.ts`),
    `// 自動生成（contracts/scripts/export-abi.mjs）。手で編集しない\nexport const ${varName} = ${JSON.stringify(abi, null, 2)} as const;\n`,
  );
  index.push(`export { ${varName} } from "./${name}.js";`);
}
writeFileSync(join(outDir, "index.ts"), index.join("\n") + "\n");
console.log(`exported ${contracts.length} ABIs to ${outDir}`);
