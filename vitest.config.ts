import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * 引擎数学层（噪声/风场/积分/时长/采样）是纯函数，node 环境即可测，
 * 不需要 jsdom/canvas——这是把数学层与 DOM/WebGL 层分离的直接收益。
 */
export default defineConfig({
  test: { environment: "node", include: ["tests/**/*.test.ts"] },
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
});
