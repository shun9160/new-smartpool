import { defineConfig } from "vitest/config";

// DB を使うテストは同じテーブルを空にするので、ファイルを順番に実行する
export default defineConfig({ test: { fileParallelism: false } });
