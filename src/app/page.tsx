import { ExhaleApp } from "@/components/ExhaleApp";

/**
 * 首页（服务器组件，产出纯静态 HTML 利于 SEO）。
 * 交互在 ExhaleApp 客户端边界内（'use client'），
 * 本文件保持服务器组件——Next.js 静态导出最外层必须是 RSC。
 */
export default function HomePage() {
  return <ExhaleApp />;
}
