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
   *   -> textarea.style.color = "transparent"（视觉交接：文字透明，卡片容器保留 §4.1[4]）
   *   -> rasterizeMirror（字素级行几何 -> 离屏 canvas 位图）
   *   -> engine.dissolve({...})
   *     -> onFrontier: 渐变 mask 按扫掠方向隐藏镜像层文字（多行垂直/单行水平）
   *     -> onComplete: mirror.dispose() + textarea color 还原 + resolve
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
        /*
         * 视觉交接（§4.1[4]）：镜像层接管文字显示，textarea 文字透明化。
         * 使用 color:transparent 而非 visibility:hidden——
         * visibility:hidden 会连同卡片容器（圆角边框/白底/阴影）一起隐藏，
         * 违反规格「DOM 文字 color:transparent（保布局占位）」。
         * color:transparent 只让文字不可见，卡片容器完整保留。
         * 镜像层文字与 textarea 文字位置重合：镜像显示、textarea 透明——
         * 视觉上只有镜像文字可见 ✓
         * 注：value 非空时浏览器不显示 placeholder，无闪现风险 ✓
         */
        textarea.style.color = "transparent";
        /* 光标也要隐藏（blur 后通常无光标，但防御性设置避免边缘情况闪烁） */
        textarea.style.caretColor = "transparent";

        /* 3) 光栅化（dpr 钳制在 rasterize 内部） */
        const raster = rasterizeMirror(mirror.el, window.devicePixelRatio || 1);
        const rect = mirror.el.getBoundingClientRect();

        /*
         * 4) 计算扫掠起点 + 镜像可视窗口高度（Defect 4 修复）。
         *
         * mirrorScrollTop = 镜像层当前滚动偏移（内容坐标 px）。
         * startY = 可见区首行的 yTop（内容坐标 px）：
         *   在 raster.lines 中找第一行 yTop >= mirrorScrollTop 的行，
         *   即用户当前视口中最上面那行的起点。
         *   → 这就是"风开始吹"的位置。
         *
         * mirrorClientHeight = 镜像元素的可视窗口高度（CSS px）：
         *   用于多行 mask pct 计算——mask 作用于镜像元素盒，
         *   必须用窗口比例（frontierContentY - scrollTop）/ mirrorClientHeight
         *   而非全文比例（contentY / contentHeight）。
         *   ← 这正是 Defect 4 的 bug 根因：旧代码用全文坐标比例定位 mask，
         *      当滚动后 scrollTop>0 时，mask 位置与镜像实际显示的可视窗口错位，
         *      导致可见行文字消失时序混乱。
         */
        const mirrorScrollTop = mirror.el.scrollTop;
        const startY = raster.lines.find(l => l.yTop >= mirrorScrollTop)?.yTop ?? 0;
        const mirrorClientHeight = mirror.el.clientHeight;

        /*
         * 5) 启动消散；onFrontier 用 CSS mask 隐藏已燃烧的镜像层文字
         *    （逐行交接的 alpha.1 近似实现：linear-gradient mask 随前沿推进——
         *    视觉等效，零重排）
         *
         * 关键：mask 方向必须与引擎燃烧前沿方向一致：
         *   - 多行文本：引擎前沿逐行从上往下扫掠 → mask 方向 to bottom
         *   - 单行文本：引擎前沿在行内从左往右扫掠 → mask 方向 to right
         * 若方向不一致，文字会在其粒子点燃前"凭空消失"（视觉脱节）。
         */
        const isSingleLine = raster.lines.length <= 1;
        handleRef.current = engine.dissolve({
          raster,
          viewportOffsetX: rect.left,
          viewportOffsetY: rect.top,
          scrollTop: mirrorScrollTop,
          charCount: [...text].length,
          theme: readFxTheme(),
          sweepStartY: startY,
          onFrontier(frontierContentY, progress01) {
            /*
             * 渐变 mask 推进（Defect 4 修复：mask 比例映射到可视窗口坐标）。
             *
             * 多行 mask pct 计算——修复前后对比：
             *
             *   【旧算法（有 bug）】：
             *     pct = contentY / contentHeight × 100
             *     问题：contentY 和 contentHeight 是全文内容坐标系的值，
             *     但 mask 作用于镜像元素盒（只显示 scrollTop 到 scrollTop+clientHeight 的内容）。
             *     当用户滚动到中部（scrollTop=400px）时，前沿 contentY=400 → pct=50%，
             *     但镜像窗口的第一行在 pct=0% 处，mask 误切了一半可见文字。
             *
             *   【新算法（修复后）】：
             *     pct = clamp((frontierContentY - scrollTop) / mirrorClientHeight × 100, 0, 100)
             *     frontierContentY - scrollTop：把内容坐标转为镜像可视窗口内的偏移
             *     / mirrorClientHeight：归一化到镜像元素盒高度（mask 的作用域）
             *     这样 mask 百分比精确对应用户在镜像中看到的文字位置。
             *
             * 单行 mask pct：直接用 progress01 × 100（水平 to right，进度即百分比）。
             *
             * 同时设置 maskImage 和 webkitMaskImage 兼容 Safari（§12）。
             */
            let pct: number;
            if (isSingleLine) {
              /* 单行：水平扫掠，pct = 扫掠进度百分比（与修复前行为一致） */
              pct = progress01 * 100;
            } else {
              /*
               * 多行：把前沿内容坐标映射到镜像可视窗口比例。
               * frontierContentY - mirrorScrollTop = 前沿在可视窗口内的偏移 px
               * / mirrorClientHeight = 归一化到 [0, 1]（镜像元素盒高度）
               * × 100 = mask 渐变百分比
               * clamp 到 [0, 100] 防止前沿尚未进入/已超出可视窗口时的越界
               */
              pct = Math.max(0, Math.min(100,
                (frontierContentY - mirrorScrollTop) / Math.max(mirrorClientHeight, 1) * 100
              ));
            }
            /*
             * 按行数选择 mask 方向：
             *   单行 → to right（水平扫掠，与引擎 x 方向前沿匹配）
             *   多行 → to bottom（垂直扫掠，与引擎逐行前沿匹配）
             */
            const direction = isSingleLine ? "to right" : "to bottom";
            mirror.el.style.maskImage =
              `linear-gradient(${direction}, transparent ${pct}%, black ${Math.min(100, pct + 8)}%)`;
            /* webkit 前缀：Safari 全版本需要（§12） */
            mirror.el.style.webkitMaskImage = mirror.el.style.maskImage;
          },
          onComplete() {
            /*
             * 消散完成：清理镜像层、还原 textarea 文字颜色和光标颜色、resolve Promise。
             * 设为 "" 让浏览器回退到 CSS 样式表定义的颜色值。
             */
            mirror.dispose();
            textarea.style.color = "";
            textarea.style.caretColor = "";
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
