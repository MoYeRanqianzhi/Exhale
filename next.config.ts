import type { NextConfig } from "next";

/**
 * Next.js 配置 —— 本站是纯静态站点（隐私铁律：无服务器接收任何数据）。
 * output:'export'  : 构建产出纯静态 out/，可部署到任何静态托管（裁决 §14-18）
 * images.unoptimized: 静态导出不支持图片优化服务，必须关闭
 */
const nextConfig: NextConfig = {
  output: "export",
  images: { unoptimized: true },
};

export default nextConfig;
