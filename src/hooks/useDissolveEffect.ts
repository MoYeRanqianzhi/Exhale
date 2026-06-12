"use client";
/**
 * React <-> 引擎桥 -- React 世界唯一允许触碰引擎的地方（技术路线 §2）。
 *
 * 职责：
 *   1) 持有覆盖层 canvas ref
 *   2) 空闲预热（setTimeout 200ms，非 rIC——rIC 在全部稳定版 Safari 默认不可用，禁止裸调——§12）
 *   3) visibilitychange -> pause/resume（切后台省电 §5）
 *   4) 组织"镜像交接 -> 光栅化 -> dissolve"释放时序
 *   5) cleanup 时销毁引擎
 *
 * 返回 { canvasRef, release, accelerate }：
 *   - canvasRef  : 绑定到覆盖层 <canvas> 上
 *   - release(ta): 执行完整释放管线，返回 Promise（动画完成时 resolve）
 *   - accelerate : 透传 handle.accelerate()（用户轻点加速）
 */
import { useEffect, useRef, useCallback } from "react";
import {
  createDissolveEngine,
  readFxTheme,
  type DissolveEngine,
  type DissolveHandle,
} from "@/effects/index";
import { createMirror } from "@/effects/dissolve/mirror";
import { rasterizeMirror } from "@/effects/dissolve/rasterize";

export function useDissolveEffect(reducedMotion: boolean) {
  /** 覆盖层 canvas 元素引用（由调用方挂到 JSX <canvas> 上） */
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /** 引擎实例（effect 内创建/销毁，生命周期 = 组件挂载期） */
  const engineRef = useRef<DissolveEngine | null>(null);
  /** 当前活跃的消散句柄（用于加速 accelerate 透传） */
  const handleRef = useRef<DissolveHandle | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;

    /* 创建引擎——budget 20000 = alpha.1 固定普通桌面档；运行时分级在 beta.1（§5） */
    const engine = createDissolveEngine(canvasRef.current, {
      budget: 20000,
      reducedMotion,
    });
    engineRef.current = engine;

    /*
     * 空闲预热：编译 shader + 分配 buffer，首次点击释放零卡顿。
     * 使用 setTimeout(200ms) 而非 requestIdleCallback——
     * rIC 在全部稳定版 Safari 默认不可用，禁止裸调——§12
     */
    const idleId = setTimeout(() => engine.prewarm(), 200);

    /* visibilitychange：切后台暂停、回来恢复（省电 §5） */
    const onVis = () => (document.hidden ? engine.pause() : engine.resume());
    document.addEventListener("visibilitychange", onVis);

    /* cleanup：组件卸载或 reducedMotion 变化时销毁引擎 */
    return () => {
      clearTimeout(idleId);
      document.removeEventListener("visibilitychange", onVis);
      engine.destroy();
      engineRef.current = null;
    };
  }, [reducedMotion]);

  /**
   * 释放：完整执行交接管线。返回 Promise 在动画完成时 resolve。
   *
   * 时序：
   *   document.fonts.ready（零成本保险 §4.1[1]）
   *   -> createMirror + takeOver（克隆样式、填文本、同步 scrollTop）
   *   -> textarea.style.visibility = "hidden"（视觉交接：镜像层接管显示）
   *   -> rasterizeMirror（字素级行几何 -> 离屏 canvas 位图）
   *   -> engine.dissolve({...})
   *     -> onFrontier: 渐变 mask 自上而下隐藏镜像层文字
   *     -> onComplete: mirror.dispose() + textarea visibility 还原 + resolve
   */
  const release = useCallback((textarea: HTMLTextAreaElement): Promise<void> => {
    return new Promise((resolve) => {
      const engine = engineRef.current;
      const text = textarea.value;
      /* 空值守卫：引擎未初始化或无文本时直接 resolve */
      if (!engine || !text) {
        resolve();
        return;
      }

      /* 1) 等字体就绪（textarea 已用该字体渲染过，此为零成本保险 §4.1[1]） */
      void document.fonts.ready.then(() => {
        /* 2) 镜像交接：克隆样式 -> 填文本 -> 同步 scrollTop（§4.2） */
        const mirror = createMirror(textarea);
        mirror.takeOver(text, textarea.scrollTop);
        /* 视觉交接：镜像层接管显示，textarea 隐去 */
        textarea.style.visibility = "hidden";

        /* 3) 光栅化（dpr 钳制在 rasterize 内部） */
        const raster = rasterizeMirror(mirror.el, window.devicePixelRatio || 1);
        const rect = mirror.el.getBoundingClientRect();

        /*
         * 4) 启动消散；onFrontier 用 CSS mask 自上而下隐藏镜像层文字
         *    （逐行交接的 alpha.1 近似实现：linear-gradient mask 随前沿推进——
         *    视觉等效，零重排）
         */
        handleRef.current = engine.dissolve({
          raster,
          viewportOffsetX: rect.left,
          viewportOffsetY: rect.top,
          scrollTop: mirror.el.scrollTop,
          charCount: [...text].length,
          theme: readFxTheme(),
          onFrontier(contentY) {
            /*
             * 渐变 mask 推进：前沿以上的文字已化为粒子，用 transparent -> black
             * 渐变隐去（pct% 完全透明，pct+8% 完全不透明——8% 软过渡带避免硬边）。
             * 同时设置 maskImage 和 webkitMaskImage 兼容 Safari（§12）。
             */
            const pct = Math.min(100, (contentY / Math.max(raster.contentHeight, 1)) * 100);
            mirror.el.style.maskImage =
              `linear-gradient(to bottom, transparent ${pct}%, black ${Math.min(100, pct + 8)}%)`;
            /* webkit 前缀：Safari 全版本需要（§12） */
            mirror.el.style.webkitMaskImage = mirror.el.style.maskImage;
          },
          onComplete() {
            /* 消散完成：清理镜像层、还原 textarea 可见性、resolve Promise */
            mirror.dispose();
            textarea.style.visibility = "";
            handleRef.current = null;
            resolve();
          },
        });
      });
    });
  }, []);

  /** 加速透传：将 accelerate 调用转发给当前活跃的消散句柄 */
  const accelerate = useCallback(() => handleRef.current?.accelerate(), []);

  return { canvasRef, release, accelerate };
}
