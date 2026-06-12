import type { Metadata } from "next";
import "@/styles/globals.css";

/**
 * 站点级元数据（alpha.1 仅 zh-CN；beta.1 时迁入 [locale] 的 generateMetadata）。
 * 文案语气遵循风格约束 §9：温柔、不说教。
 */
export const metadata: Metadata = {
  title: "一吐为快 Exhale — 倾诉烦恼，让它随风而去",
  description:
    "写下让你不痛快的事，看着它像灰烬一样随风消散。不保存、不发送、开源可查。",
};

/**
 * 根布局。
 * lang="zh-CN"      : alpha.1 固定简中（beta.1 起随 locale 路由变化）
 * translate="no"    : 隐私红线（裁决相关 §9）——整页翻译功能会把 DOM 文本
 *                     （含释放中的镜像层全文）上传给翻译服务，必须全局禁用
 */
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" translate="no">
      <body>{children}</body>
    </html>
  );
}
