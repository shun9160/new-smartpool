import { defineConfig } from "hardhat/config";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// solc は npm パッケージ（soljson）を使う。コンパイラのダウンロードを不要にするため
const solcPath = require.resolve("solc/soljson.js");

// ローカルの Solidity テスト実行用（forge-std 互換）。本番の開発ツールは Foundry（foundry.toml）。
export default defineConfig({
  solidity: {
    version: "0.8.28",
    path: solcPath,
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun", viaIR: true },
  },
  paths: { sources: "./src", tests: { solidity: "./test" } },
});
