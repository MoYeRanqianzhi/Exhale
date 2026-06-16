"use client";
/**
 * MeshAuroraBackground —— WebGL 网格极光背景组件（替代旧版 CSS radial-gradient 方案）。
 *
 * 内部创建一个全屏 <canvas>，由 meshGradient.ts 的 WebGL 引擎驱动渲染。
 * 从 CSS 令牌（tokens.css）读取极光五色组，自动响应暗色模式切换。
 *
 * 生命周期管理（6 个 useEffect）：
 *   1. 引擎初始化/销毁
 *   2. dimmed 调光控制
 *   3. 窗口尺寸监听
 *   4. 鼠标位置跟踪
 *   5. 页面可见性暂停/恢复
 *   6. 暗色模式切换时重新读取颜色令牌
 *
 * 无障碍 / 性能：
 *   - canvas 标记 aria-hidden="true" + pointer-events: none（纯装饰层）
 *   - prefers-reduced-motion 时不启动 rAF 循环（引擎默认渲染静态单帧）
 *   - 仅一个 draw call（全屏 quad），powerPreference: 'low-power'
 */

import { useCallback, useEffect, useRef } from "react";

import {
  createMeshAurora,
  type MeshAuroraRenderer,
} from "@/effects/aurora/meshGradient";
import { useReducedMotion } from "@/hooks/useReducedMotion";

/* ====================================================================== *
 * CSS 颜色解析（与 dissolve-v2/engine.ts parseCssColor 同源）
 * ====================================================================== */

/**
 * 极光五色对应的 CSS 令牌名称（tokens.css 定义）。
 * 亮/暗模式下由 @media(prefers-color-scheme:dark) 自动覆盖值。
 */
const AURORA_TOKEN_NAMES = [
  "--color-aurora-1", /* 薄荷绿 */
  "--color-aurora-2", /* 天空蓝 */
  "--color-aurora-3", /* 薰衣草 */
  "--color-aurora-4", /* 樱花粉 */
  "--color-aurora-5", /* 蜜桃橙 */
] as const;

/**
 * 极光五色的硬编码回退值（亮色模式默认）。
 * 仅在 CSS 令牌完全缺失时使用——保证极光不会因令牌丢失而变成黑屏。
 */
const FALLBACK_COLORS: [number, number, number][] = [
  [0.66, 0.90, 0.81], /* #A8E6CF 薄荷绿 */
  [0.60, 0.82, 0.96], /* #9AD0F5 天空蓝 */
  [0.76, 0.71, 0.97], /* #C3B5F7 薰衣草 */
  [1.00, 0.77, 0.87], /* #FFC4DD 樱花粉 */
  [1.00, 0.89, 0.78], /* #FFE3C8 蜜桃橙 */
];

/**
 * 将 CSS 颜色字符串解析为 WebGL 归一化 RGB 三元组 [0-1]。
 *
 * 支持格式：
 *   - #RRGGBB（6 位十六进制）
 *   - rgb(r, g, b) / rgba(r, g, b, a)
 *
 * 解析失败时返回暖灰回退值——主题令牌缺失/格式异常不应导致渲染崩溃。
 * 与 dissolve-v2/engine.ts parseCssColor 逻辑一致。
 */
function parseCssColor(s: string): [number, number, number] {
  /* 尝试 #RRGGBB（6 位 hex，不含 alpha 通道） */
  const hex = s.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  /* 尝试 rgb(r, g, b) 或 rgba(r, g, b, a) */
  const rgb = s.trim().match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return [+rgb[1] / 255, +rgb[2] / 255, +rgb[3] / 255];
  /* 兜底：暖灰——令牌解析失败不应毁掉极光背景 */
  return [0.85, 0.84, 0.88];
}

/**
 * 从文档根 CSS 令牌读取极光五色组，解析为 WebGL 归一化 RGB。
 *
 * 读取流程：getComputedStyle(document.documentElement) → 逐一读取 --color-aurora-N
 * → parseCssColor 解析 → 缺失时使用 FALLBACK_COLORS 硬编码回退。
 */
function readAuroraColors(): [number, number, number][] {
  const cs = getComputedStyle(document.documentElement);
  return AURORA_TOKEN_NAMES.map((name, i) => {
    const raw = cs.getPropertyValue(name).trim();
    /* 令牌缺失（空字符串）时使用对应的硬编码回退色 */
    return raw ? parseCssColor(raw) : FALLBACK_COLORS[i];
  });
}

/* ====================================================================== *
 * 组件 Props
 * ====================================================================== */

/** DOM 元素矩形（像素坐标） */
export interface DOMRect2D {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface MeshAuroraBackgroundProps {
  /** 聚焦模式标志 */
  dimmed?: boolean;
  /** 容器的 DOM 像素矩形（驱动 SDF 圆角矩形位置和大小） */
  cardRect?: DOMRect2D;
  /** 按钮中心的 DOM 像素坐标 */
  btnCenter?: { x: number; y: number };
}

/* ====================================================================== *
 * MeshAuroraBackground 组件
 * ====================================================================== */

export function MeshAuroraBackground({
  dimmed = false,
  cardRect,
  btnCenter,
}: MeshAuroraBackgroundProps) {
  /** canvas DOM 引用 */
  const canvasRef = useRef<HTMLCanvasElement>(null);

  /** 渲染器实例引用（跨 useEffect 共享，由初始化 effect 创建） */
  const rendererRef = useRef<MeshAuroraRenderer | null>(null);

  /** 记录用户是否偏好减少动效（决定是否启动 rAF 循环） */
  const prefersReducedMotion = useReducedMotion();

  /**
   * 读取 CSS 令牌并更新渲染器颜色的便捷函数。
   * 被初始化 effect 和暗色模式切换 effect 共用。
   */
  const syncColorsToRenderer = useCallback(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    const colors = readAuroraColors();
    renderer.setColors(colors);
  }, []);

  /* ================================================================== *
   * Effect 1：引擎初始化与销毁
   *
   * 挂载时创建 WebGL 渲染器实例，设置初始颜色，
   * 根据 reduced-motion 决定是否启动动画循环。
   * 卸载时销毁渲染器释放全部 GL 资源。
   * ================================================================== */
  useEffect(() => {
    const canvas = canvasRef.current;
    /* canvas 未挂载（SSR 或 ref 异常）——无法创建渲染器 */
    if (!canvas) return;

    /* 创建 WebGL 渲染器（WebGL 不可用时返回 null） */
    const renderer = createMeshAurora(canvas);
    if (!renderer) {
      /* WebGL 完全不可用——静默降级，保留空白 canvas（不崩溃） */
      /* 未来可在此处挂载 CSS 渐变降级方案 */
      return;
    }

    /* 保存渲染器引用供其他 effect 使用 */
    rendererRef.current = renderer;

    /* 从 CSS 令牌读取极光五色并传入渲染器 */
    const colors = readAuroraColors();
    renderer.setColors(colors);

    /* 根据 reduced-motion 偏好决定是否启动动画循环 */
    /* 引擎默认渲染一帧静态画面——不调用 start() 即为静态模式 */
    if (!prefersReducedMotion) {
      renderer.start();
    }

    /* 清理：卸载时销毁渲染器，释放 GL 上下文、buffers、program */
    return () => {
      renderer.destroy();
      rendererRef.current = null;
    };
    /* 依赖 prefersReducedMotion：动效偏好改变时需重建渲染器 */
  }, [prefersReducedMotion]);

  /* ================================================================== *
   * Effect 2：dimmed 调光控制
   *
   * dimmed prop 变化时调用 renderer.setDim() 更新 uDim uniform。
   * dimmed=true → 1.0（全暗），dimmed=false → 0.0（正常亮度）。
   * ================================================================== */
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.setDim(dimmed ? 1.0 : 0.0);
  }, [dimmed]);

  /* ================================================================== *
   * Effect 2b：DOM 元素位置同步
   *
   * cardRect / btnCenter 变化时将像素坐标传入渲染器，
   * 内部换算为 3D 坐标更新 SDF 形状位置。
   * ================================================================== */
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer || !cardRect || !btnCenter) return;
    renderer.setDOMRects(cardRect, btnCenter);
  }, [cardRect, btnCenter]);

  /* ================================================================== *
   * Effect 3：窗口尺寸监听
   *
   * 使用 ResizeObserver 监听 canvas 容器尺寸变化，
   * 触发 renderer.resize() 更新 backing store 和 GL 视口。
   * ResizeObserver 优于 window resize 事件——能捕获容器级别的尺寸变化。
   * ================================================================== */
  useEffect(() => {
    const renderer = rendererRef.current;
    const canvas = canvasRef.current;
    if (!renderer || !canvas) return;

    /* 使用 ResizeObserver 捕获 canvas 元素的尺寸变化 */
    const ro = new ResizeObserver(() => {
      renderer.resize();
    });
    ro.observe(canvas);

    /* 清理：卸载时断开 ResizeObserver */
    return () => {
      ro.disconnect();
    };
  }, [prefersReducedMotion]); /* 与 effect 1 同步重建 */

  /* ================================================================== *
   * Effect 4：鼠标位置跟踪
   *
   * 监听 document 级 mousemove 事件，将鼠标位置归一化为 (0-1)
   * 传入渲染器，驱动极光梯度的微妙偏移（交互反馈）。
   * 触屏设备跳过注册——没有持续的鼠标悬停位置。
   * ================================================================== */
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;

    /* 触屏设备无持续鼠标位置，跳过监听（避免无意义的事件处理） */
    if (
      typeof navigator !== "undefined" &&
      navigator.maxTouchPoints > 0
    ) {
      return;
    }

    /** mousemove 处理器：归一化坐标传入渲染器 */
    function handleMouseMove(e: MouseEvent): void {
      renderer!.setMouse(
        e.clientX / window.innerWidth,
        e.clientY / window.innerHeight,
      );
    }

    /* passive: true —— 告知浏览器此监听器不会 preventDefault()，优化滚动性能 */
    document.addEventListener("mousemove", handleMouseMove, { passive: true });

    /* 清理：卸载时移除监听器 */
    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
    };
  }, [prefersReducedMotion]); /* 与 effect 1 同步重建 */

  /* ================================================================== *
   * Effect 5：页面可见性暂停/恢复
   *
   * 监听 document visibilitychange 事件：
   *   - 页面隐藏（切换标签/最小化）→ 暂停 rAF 循环，节省 CPU/GPU
   *   - 页面可见 → 恢复渲染循环
   * 仅在非 reduced-motion 模式下生效（静态模式无需暂停/恢复）。
   * ================================================================== */
  useEffect(() => {
    const renderer = rendererRef.current;
    /* 静态模式或无渲染器——无需监听可见性变化 */
    if (!renderer || prefersReducedMotion) return;

    /** visibilitychange 处理器 */
    function handleVisibility(): void {
      if (document.hidden) {
        renderer!.pause();
      } else {
        renderer!.start();
      }
    }

    document.addEventListener("visibilitychange", handleVisibility);

    /* 清理：卸载时移除监听器 */
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [prefersReducedMotion]);

  /* ================================================================== *
   * Effect 6：暗色模式切换时重新读取颜色令牌
   *
   * 监听 matchMedia('(prefers-color-scheme: dark)') 变化事件，
   * 当用户切换系统暗色模式时重新从 CSS 令牌读取极光五色并更新渲染器。
   * 利用 CSS 自动覆盖（tokens.css @media(prefers-color-scheme:dark)）
   * 确保 WebGL 颜色与 CSS 主题一致。
   * ================================================================== */
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;

    const mql = window.matchMedia("(prefers-color-scheme: dark)");

    /** 暗色模式切换处理器：重新读取 CSS 令牌并更新渲染器颜色 */
    function handleColorSchemeChange(): void {
      /* 等待一个微任务，确保浏览器已应用新的 CSS 变量值 */
      requestAnimationFrame(() => {
        syncColorsToRenderer();
      });
    }

    mql.addEventListener("change", handleColorSchemeChange);

    /* 清理：卸载时移除监听器 */
    return () => {
      mql.removeEventListener("change", handleColorSchemeChange);
    };
  }, [prefersReducedMotion, syncColorsToRenderer]);

  /* ================================================================== *
   * 渲染
   * ================================================================== */

  return (
    <canvas
      ref={canvasRef}
      /* 纯装饰层——屏幕阅读器完全跳过 */
      aria-hidden="true"
      /*
       * 样式说明：
       *   - aurora-container：关联 globals.css 的 opacity/filter transition
       *   - fixed inset-0：铺满视口
       *   - z-0：确保在所有内容之下
       *   - pointer-events-none：不拦截任何用户交互
       */
      className="aurora-container fixed inset-0 z-0 h-dvh w-screen pointer-events-none"
    />
  );
}
