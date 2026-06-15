"use client";
/**
 * React <-> 引擎桥 -- React 世界唯一允许触碰引擎的地方（技术路线 §2）。
 *
 * v2 变更（底图纹理自擦除，DOM mask 体系整体删除——裁决 V2-5）：
 *   - 删除全部 mask/gradient 逻辑（onFrontier、maskImage、webkitMaskImage、
 *     isSingleLine、scaleX、direction ——全部删除）
 *   - 镜像层 rasterize 后立即 dispose（不保留用于视觉显示——底图纹理替代）
 *   - 新增 fontSizeDevPx 传入 DissolveSpec（bake 参数缩放需要）
 *   - 保留 sweepStartY 传入 DissolveSpec
 *
 * 保留（v1 缺陷修复仍有效）：
 *   - textarea color:transparent + caretColor:transparent（视觉交接）
 *   - finish() 幂等清理模式 + cleanupRef 兜底（Fix 2）
 *   - reducedMotion 分支的 1.2s opacity+blur 淡出（Fix 1 §14-4/§7.5）
 *
 * 职责：
 *   1) 持有覆盖层 canvas ref
 *   2) 空闲预热（setTimeout 200ms，非 rIC——§12 Safari 兼容）
 *   3) visibilitychange -> pause/resume（切后台省电 §5）
 *   4) 组织"镜像交接 -> 光栅化 -> 镜像回收 -> dissolve"释放时序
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

  /**
   * 兜底清理函数引用（Fix 2 §14-4：组件卸载/reducedMotion 翻转时的防泄漏守卫）。
   *
   * release() 内部将 finish() 挂到此 ref 上；useEffect cleanup 时若仍有进行中的
   * 释放流程，则调用此 ref 执行与 finish() 等价的 DOM 还原。
   */
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;

    /* 创建引擎（v2：budget 可选，内部自动判断桌面/移动档） */
    const engine = createDissolveEngine(canvasRef.current, {
      reducedMotion,
    });
    engineRef.current = engine;

    /*
     * 空闲预热：编译 shader + 查询 GL 限制，首次点击释放零卡顿。
     * 使用 setTimeout(200ms) 而非 requestIdleCallback——
     * rIC 在全部稳定版 Safari 默认不可用，禁止裸调——§12
     */
    const idleId = setTimeout(() => engine.prewarm(), 200);

    /* visibilitychange：切后台暂停、回来恢复（省电 §5） */
    const onVis = () => (document.hidden ? engine.pause() : engine.resume());
    document.addEventListener("visibilitychange", onVis);

    /*
     * cleanup：组件卸载或 reducedMotion 变化时销毁引擎。
     *
     * Fix 2 补充：engine.destroy() 取消 rAF 但不触发 onComplete，
     * 若此时有进行中的释放流程（cleanupRef.current 非 null），
     * 必须手动执行兜底清理。
     */
    return () => {
      clearTimeout(idleId);
      document.removeEventListener("visibilitychange", onVis);
      /* 兜底清理：若有进行中的释放流程，先收尾（幂等） */
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
      engine.destroy();
      engineRef.current = null;
    };
  }, [reducedMotion]);

  /**
   * 释放：完整执行交接管线。返回 Promise 在动画完成时 resolve。
   *
   * v2 时序（底图自擦除，无 DOM mask）：
   *   document.fonts.ready
   *   -> createMirror + takeOver（克隆样式、填文本、同步 scrollTop）
   *   -> textarea.style.color = "transparent"（视觉交接）
   *   -> reducedMotion? → 走 1.2s opacity+blur 淡出（镜像保留显示）
   *   -> 正常路径：
   *      -> rasterizeMirror（光栅化 → 位图块 + 行几何）
   *      -> mirror.dispose()（v2：镜像立即回收——底图纹理替代可视化）
   *      -> engine.dissolve({...})
   *      -> onComplete: textarea 还原 + resolve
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

      /* 1) 等字体就绪（零成本保险 §4.1[1]） */
      void document.fonts.ready.then(() => {
        /*
         * Fix 2：整体 try/catch 包裹——rasterize 的 getContext("2d") 可能返回 null
         * （iOS 内存压力），或其他意外异常。catch 兜底确保释放流程对用户总能收尾。
         */
        try {
          /* 2) 镜像交接：克隆样式 -> 填文本 -> 同步 scrollTop */
          const mirror = createMirror(textarea);
          mirror.takeOver(text, textarea.scrollTop);
          /*
           * 视觉交接：textarea 文字透明化。
           * 使用 color:transparent 而非 visibility:hidden——
           * visibility:hidden 会连同卡片容器一起隐藏。
           */
          textarea.style.color = "transparent";
          /* 光标也要隐藏（防御性设置避免边缘情况闪烁） */
          textarea.style.caretColor = "transparent";

          /*
           * Fix 2 核心：幂等收尾函数——onComplete 与 catch 共用。
           */
          let cleaned = false;
          const finish = () => {
            if (cleaned) return; /* 幂等守卫 */
            cleaned = true;
            /* v2 正常路径中 mirror 已提前 dispose（见下方），此处对 reduced 路径兜底 */
            try { mirror.dispose(); } catch { /* 已 dispose 则静默 */ }
            textarea.style.color = "";
            textarea.style.caretColor = "";
            handleRef.current = null;
            cleanupRef.current = null;
            resolve();
          };

          /* 将 finish 挂到 hook 级 ref，供 useEffect cleanup 兜底调用 */
          cleanupRef.current = finish;

          /*
           * Fix 1（§14-4/§7.5：reduced-motion 统一 1.2s opacity+blur 淡出）。
           *
           * reducedMotion 为 true 时——
           *   1) 跳过 rasterizeMirror（传空 raster 给引擎）
           *   2) 对 mirror.el 设置 CSS transition：opacity 1→0 + blur 0→6px
           *   3) 引擎 1200ms 计时器触发 onComplete 后照常 finish()
           *
           * 注意：reducedMotion 是唯一保留镜像可见显示的路径。
           * v2 正常路径中 mirror 在 rasterize 后立即 dispose。
           */
          if (reducedMotion) {
            /* 传空 raster——引擎 reduced 路径不读光栅数据 */
            const emptyRaster = { blocks: [], contentWidth: 0, contentHeight: 0, lines: [] };
            const rect = mirror.el.getBoundingClientRect();

            /* 设置 CSS transition：opacity + filter 同步 1.2s 淡出 */
            mirror.el.style.transition =
              "opacity 1.2s var(--ease-in-soft, ease-in), filter 1.2s var(--ease-in-soft, ease-in)";

            /* 下一帧触发过渡（rAF + 强制 reflow——老 WebKit 兼容） */
            requestAnimationFrame(() => {
              void mirror.el.offsetWidth;
              mirror.el.style.opacity = "0";
              mirror.el.style.filter = "blur(6px)";
            });

            /* 启动引擎 dissolve（走 reduced 路径：1200ms setTimeout → onComplete） */
            handleRef.current = engine.dissolve({
              raster: emptyRaster,
              viewportOffsetX: rect.left,
              viewportOffsetY: rect.top,
              scrollTop: mirror.el.scrollTop,
              charCount: [...text].length,
              theme: readFxTheme(),
              fontSizeDevPx: 16 * (window.devicePixelRatio || 1), /* 降级默认值 */
              onComplete: finish,
            });

            return; /* reduced 路径到此结束 */
          }

          /* ────── 以下为正常粒子动画路径（reducedMotion === false） ────── */

          /* 3) 光栅化（dpr 钳制在 rasterize 内部） */
          const raster = rasterizeMirror(mirror.el, window.devicePixelRatio || 1);
          const rect = mirror.el.getBoundingClientRect();

          /*
           * v2 关键变更：光栅化完成后立即回收镜像层。
           *
           * v1 中镜像保留用于 DOM mask 推进（onFrontier 驱动 CSS mask-image）；
           * v2 底图纹理自擦除（§2 裁决 V2-5），不再需要镜像可见。
           * 提前回收释放 DOM 节点、减少重排/重绘开销。
           */
          mirror.dispose();

          /*
           * 4) 计算扫掠起点和字号（v2 需要 fontSizeDevPx）。
           *
           * mirrorScrollTop：取 rect 快照前的 scrollTop（mirror 已 dispose，
           * 不能再读 mirror.el.scrollTop——用 textarea 的原始 scrollTop 代替）。
           *
           * sweepStartY：可见区首行 yTop（内容坐标 px），风从这里开始吹。
           */
          const scrollTop = textarea.scrollTop;
          const startY = raster.lines.find(l => l.yTop >= scrollTop)?.yTop ?? 0;

          /** 字号的设备像素值（bake 参数缩放需要） */
          const cs = getComputedStyle(textarea);
          const fontSizeDevPx = parseFloat(cs.fontSize) * (window.devicePixelRatio || 1);

          /* 5) 启动消散 */
          handleRef.current = engine.dissolve({
            raster,
            viewportOffsetX: rect.left,
            viewportOffsetY: rect.top,
            scrollTop,
            charCount: [...text].length,
            theme: readFxTheme(),
            sweepStartY: startY,
            fontSizeDevPx,
            /*
             * v2：onFrontier 不再需要（底图自擦除，无需 DOM mask 同步）。
             * 保留接口但不传回调——引擎内部 onFrontier 为可选，不调用即可。
             */
            onComplete: finish,
          });
        } catch (err) {
          /*
           * Fix 2 异常兜底：释放流程对用户必须总能收尾。
           * console.warn 记录错误——绝不携带用户文本（隐私红线 §9）。
           */
          console.warn("[Exhale] release 异常，执行兜底清理:", err);
          if (cleanupRef.current) {
            cleanupRef.current();
          } else {
            /* mirror 创建前抛错：无需清理镜像，仅还原 textarea 并 resolve */
            textarea.style.color = "";
            textarea.style.caretColor = "";
            resolve();
          }
        }
      });
    });
  }, [reducedMotion]);

  /** 加速透传：将 accelerate 调用转发给当前活跃的消散句柄 */
  const accelerate = useCallback(() => handleRef.current?.accelerate(), []);

  return { canvasRef, release, accelerate };
}
