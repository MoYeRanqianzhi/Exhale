"use client";
/**
 * AuroraBackground —— 极光流动背景组件（风格约束 §4 基础层）。
 *
 * 实现思路（§4 渐进增强三段式·第一段）：
 *   - 4-5 个绝对定位 div，各自携带大尺寸 radial-gradient 作为光斑。
 *   - 用渐变自身羽化到 transparent（不用 filter:blur() —— 大半径 blur
 *     GPU 开销大且糊成脏雾，§4 明确禁止）。
 *   - mix-blend-mode: screen 让光斑在亮色底上自然叠加。
 *   - 每个光斑仅用 transform 做 20-40s 错相位漂移——纯合成器动画，零 JS。
 *
 * Props：
 *   - dimmed: boolean —— 聚焦模式（§8 交互 #1）：输入聚焦时极光减速降饱和，
 *     通过 opacity + saturate(0.5) 实现视觉收敛，过渡由 CSS transition 驱动。
 *
 * 无障碍 / 性能：
 *   - pointer-events: none —— 光斑纯视觉，不拦截交互。
 *   - aria-hidden="true" —— 屏幕阅读器完全跳过。
 *   - prefers-reduced-motion: reduce 时通过 CSS 媒体查询暂停所有动画（§7.5）。
 *   - 暗色模式下极光色令牌由 tokens.css @media(prefers-color-scheme:dark) 自动覆盖。
 */

import React from "react";

/* ────────────────────────────────────────────
 * 光斑配置表
 * ────────────────────────────────────────────
 * 每个光斑定义：CSS 渐变所用的极光色令牌、尺寸、初始位置、动画类名。
 * 位置分散于视口四角与中央，保证极光铺满整个背景（§4 基础层要求 4-5 个 div）。
 */

/** 单个极光光斑的配置 */
interface AuroraBlob {
  /** 使用的极光色 CSS 变量名（对应 tokens.css 中的 --color-aurora-N） */
  colorVar: string;
  /** 光斑宽度（vw 单位），范围 50-70 */
  width: string;
  /** 光斑高度（vh 单位），范围 50-70 */
  height: string;
  /** CSS top 定位值 */
  top: string;
  /** CSS left 定位值 */
  left: string;
  /** 对应的 CSS 动画类名（关联 globals.css 中的 @keyframes aurora-drift-N） */
  animationClass: string;
}

/**
 * 五个极光光斑的布局配置。
 * 位置参考：左上、右上、中偏左下、右下、中央——保证覆盖整个视口且有自然重叠。
 */
const AURORA_BLOBS: AuroraBlob[] = [
  {
    /* 光斑 1：薄荷绿，左上区域 */
    colorVar: "var(--color-aurora-1)",
    width: "60vw",
    height: "60vh",
    top: "-15%",
    left: "-10%",
    animationClass: "animate-aurora-drift-1",
  },
  {
    /* 光斑 2：天空蓝，右上区域 */
    colorVar: "var(--color-aurora-2)",
    width: "55vw",
    height: "55vh",
    top: "-5%",
    left: "50%",
    animationClass: "animate-aurora-drift-2",
  },
  {
    /* 光斑 3：薰衣草紫，中偏左下 */
    colorVar: "var(--color-aurora-3)",
    width: "65vw",
    height: "65vh",
    top: "30%",
    left: "-5%",
    animationClass: "animate-aurora-drift-3",
  },
  {
    /* 光斑 4：樱花粉，右下区域 */
    colorVar: "var(--color-aurora-4)",
    width: "50vw",
    height: "55vh",
    top: "45%",
    left: "55%",
    animationClass: "animate-aurora-drift-4",
  },
  {
    /* 光斑 5：蜜桃橙，视口中央——与其他光斑重叠产生温暖混色 */
    colorVar: "var(--color-aurora-5)",
    width: "55vw",
    height: "50vh",
    top: "15%",
    left: "25%",
    animationClass: "animate-aurora-drift-5",
  },
];

/* ────────────────────────────────────────────
 * 组件 Props
 * ──────────────────────────────────────────── */

interface AuroraBackgroundProps {
  /**
   * 聚焦模式标志（§8 交互 #1）。
   * 当用户聚焦输入框时传入 true，极光进入"减速降饱和"状态：
   *   - opacity 降至 0.4（视觉收敛，不喧宾夺主）
   *   - filter: saturate(0.5)（色彩退让，让用户专注于文字）
   * 过渡时长 0.6s，缓动 --ease-in-soft（退场曲线，§7.3）。
   */
  dimmed?: boolean;
}

/* ────────────────────────────────────────────
 * 极光背景组件
 * ──────────────────────────────────────────── */

export function AuroraBackground({ dimmed = false }: AuroraBackgroundProps) {
  return (
    <div
      /* 容器层：固定定位铺满视口，z-0 确保在所有内容之下 */
      className="aurora-container fixed inset-0 z-0 overflow-hidden pointer-events-none"
      /* 聚焦模式：降低不透明度 + 去饱和（§8 交互 #1） */
      style={
        dimmed
          ? { opacity: 0.4, filter: "saturate(0.5)" }
          : { opacity: 1, filter: "saturate(1)" }
      }
      /* 纯装饰层，对屏幕阅读器完全隐藏 */
      aria-hidden="true"
    >
      {AURORA_BLOBS.map((blob, index) => (
        <div
          key={index}
          /*
           * 每个光斑的样式构成：
           *   - 绝对定位 + 预设位置（分散于视口各区域）
           *   - radial-gradient(closest-side, ...)：渐变自身羽化，不用 filter:blur()
           *   - mix-blend-mode: screen：光斑叠加模式（亮色模式下最自然）
           *   - 对应的漂移动画类（20-40s 周期，纯 transform 合成器动画）
           */
          className={`absolute rounded-full mix-blend-screen ${blob.animationClass}`}
          style={{
            width: blob.width,
            height: blob.height,
            top: blob.top,
            left: blob.left,
            /*
             * radial-gradient(closest-side, 色 0%, transparent 70%)
             * closest-side 让渐变形状适应元素的最短边，
             * 70% 处过渡到透明实现柔和羽化（§4 要求）。
             */
            background: `radial-gradient(closest-side, ${blob.colorVar} 0%, transparent 70%)`,
          }}
        />
      ))}
    </div>
  );
}
