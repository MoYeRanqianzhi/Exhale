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

  /**
   * 兜底清理函数引用（Fix 2 §14-4：组件卸载/reducedMotion 翻转时的防泄漏守卫）。
   *
   * release() 内部将 finish() 挂到此 ref 上；useEffect cleanup 时若仍有进行中的
   * 释放流程，则调用此 ref 执行与 finish() 等价的 DOM 还原 + mirror 回收。
   * 这保证即使 engine.destroy() 不触发 onComplete，镜像也不会泄漏在 DOM 中。
   */
  const cleanupRef = useRef<(() => void) | null>(null);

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

    /*
     * cleanup：组件卸载或 reducedMotion 变化时销毁引擎。
     *
     * Fix 2 补充：engine.destroy() 取消 rAF 但不触发 onComplete，
     * 若此时有进行中的释放流程（cleanupRef.current 非 null），
     * 必须手动执行兜底清理——否则 mirror 元素泄漏在 DOM、textarea 颜色永远透明。
     */
    return () => {
      clearTimeout(idleId);
      document.removeEventListener("visibilitychange", onVis);
      /* 兜底清理：若有进行中的释放流程，先收尾（幂等——finish 内部判断已清理则跳过） */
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
   * 时序：
   *   document.fonts.ready（零成本保险 §4.1[1]）
   *   -> createMirror + takeOver（克隆样式、填文本、同步 scrollTop）
   *   -> textarea.style.color = "transparent"（视觉交接：文字透明，卡片容器保留 §4.1[4]）
   *   -> rasterizeMirror（字素级行几何 -> 离屏 canvas 位图）
   *      ⤷ reduced-motion 时跳过光栅化（传空 raster，避免 MB 级无用功 §14-4/§7.5）
   *   -> engine.dissolve({...})
   *     -> onFrontier: 渐变 mask 按扫掠方向隐藏镜像层文字（多行垂直/单行水平）
   *     -> onComplete: mirror.dispose() + textarea color 还原 + resolve
   *
   * Fix 2（失败路径兜底）：
   *   then 主体整体包 try/catch；catch 时 mirror.dispose()、还原 textarea、resolve()。
   *   释放流程对用户必须总能收尾——错误仅 console.warn，且绝不携带用户文本（隐私红线 §9）。
   *   "清理+还原+resolve"提成幂等 finish()，onComplete 与 catch 共用。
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
        /*
         * Fix 2：整体 try/catch 包裹——rasterize 的 getContext("2d") 可能返回 null
         * （iOS 内存压力），或其他意外异常。catch 兜底确保释放流程对用户总能收尾。
         */
        try {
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

          /*
           * Fix 2 核心：幂等收尾函数——onComplete 与 catch 共用。
           *
           * 「已清理」标志 cleaned 保证多次调用无副作用：
           *   - 正常路径：onComplete 调用 finish() → cleaned=true
           *   - 异常路径：catch 调用 finish() → cleaned=true
           *   - 组件卸载兜底：cleanupRef.current() 调用 finish() → 若已清理则跳过
           */
          let cleaned = false;
          const finish = () => {
            if (cleaned) return; /* 幂等守卫：已清理则跳过 */
            cleaned = true;
            mirror.dispose();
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
           * 现状问题：reduced 路径引擎只 setTimeout(1200) 然后 onComplete，
           * 镜像层文字在 1.2s 内原地静置、然后瞬间消失——产生"被删除感"而非"释然感"。
           *
           * 修复：reducedMotion 为 true 时——
           *   1) 跳过 rasterizeMirror（传空 raster 给引擎；引擎 reduced 路径不读它，
           *      同时避免 MB 级位图的无用功——顺带修掉 Minor 发现）
           *   2) mirror.takeOver 后对 mirror.el 设置 CSS transition：
           *      opacity 1→0 + blur 0→6px，时长 1.2s，ease-in-soft 缓动
           *   3) 下一帧触发过渡（rAF 强制 reflow），目标态 opacity:0 + blur(6px)
           *   4) 引擎 1200ms 计时器触发 onComplete 后照常 finish()
           *
           * 轻微 blur 让文字"散开"而非"删除"，与粒子路径的消散叙事一致。
           */
          if (reducedMotion) {
            /* 传空 raster——引擎 reduced 路径不读光栅数据，跳过 MB 级位图序列化 */
            const emptyRaster = { blocks: [], contentWidth: 0, contentHeight: 0, lines: [] };
            const rect = mirror.el.getBoundingClientRect();

            /*
             * 设置 CSS transition：opacity + filter 同步 1.2s 淡出。
             * --ease-in-soft 是全站统一缓动变量（§7.5）；回退 ease-in。
             */
            mirror.el.style.transition =
              "opacity 1.2s var(--ease-in-soft, ease-in), filter 1.2s var(--ease-in-soft, ease-in)";

            /*
             * 下一帧触发过渡——rAF 确保浏览器已提交初始状态（opacity:1, filter:none），
             * 然后设目标态，触发 CSS transition 的插值动画。
             * rAF 内先强制 reflow（读 offsetWidth）：老 WebKit（Safari 14–15）对
             * 同任务内新插入元素可能在首个 rAF 时仍未提交样式，导致过渡被跳过、
             * 文字瞬间消失（"被删除感"，违背 §14-4）——一次同步布局读取可根除。
             */
            requestAnimationFrame(() => {
              void mirror.el.offsetWidth; // 强制样式/布局提交（见上方注释）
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
              onComplete: finish,
            });

            return; /* reduced 路径到此结束，不走下面的光栅化+粒子路径 */
          }

          /* ────── 以下为正常粒子动画路径（reducedMotion === false） ────── */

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
               * 单行 mask pct（Fix 3 终审 Important-3：比例尺换算）：
               *   旧代码 pct = progress01 × 100 作用于镜像 border-box 全宽（≈640px），
               *   但引擎点燃按 contentWidth（短句仅 ~64px）→ mask 以 ~10× 速度跑赢点燃波。
               *   修复：pct = progress01 × scaleX × 100，其中
               *   scaleX = min(1, raster.contentWidth / mirror.el.clientWidth)
               *   将引擎内容坐标系的进度缩放到镜像盒坐标系。
               *
               *   数值推演（终审 Important-3 场景）：
               *     contentWidth = 64px, mirror.el.clientWidth = 640px
               *     → scaleX = 64/640 = 0.1
               *     → progress01=1.0 时 pct = 1.0 × 0.1 × 100 = 10%
               *     → mask 渐变 transparent 10% → black 18%，恰好覆盖文字右边界 ✓
               *
               * 同时设置 maskImage 和 webkitMaskImage 兼容 Safari（§12）。
               */
              let pct: number;
              if (isSingleLine) {
                /*
                 * Fix 3（单行 mask 比例尺修正 —— 终审 Important-3）：
                 *
                 * mask 渐变以镜像元素盒（clientWidth）为坐标系，
                 * 但引擎扫掠进度 progress01 是以 raster.contentWidth 为坐标系的归一化值。
                 * 当短句（如 "Hi"）contentWidth 远小于盒宽时，两个坐标系比例尺不同：
                 *   pct = progress01 × 100 会让 mask 以元素盒的全宽速度推进，
                 *   远快于引擎粒子点燃的实际速度 → 文字在粒子点燃前就被 mask 擦除。
                 *
                 * 修复：乘以 scaleX = min(1, contentWidth / clientWidth) 做坐标系换算。
                 * min(1, ...) 防止 contentWidth > clientWidth 时 pct 超过 100%
                 * （正常不会发生——文字不会比盒子宽，但防御性钳制）。
                 */
                const scaleX = Math.min(1, raster.contentWidth / Math.max(mirror.el.clientWidth, 1));
                pct = progress01 * scaleX * 100;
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
            /*
             * 消散完成：调用幂等 finish() 执行清理+还原+resolve。
             * 设为 "" 让浏览器回退到 CSS 样式表定义的颜色值。
             */
            onComplete: finish,
          });
        } catch (err) {
          /*
           * Fix 2 异常兜底：释放流程对用户必须总能收尾（§9 隐私红线）。
           *
           * 可能的异常源：
           *   - rasterizeMirror 内 getContext("2d") 返回 null（iOS 内存压力）
           *   - createMirror / takeOver 中的 DOM 操作异常
           *   - 其他不可预见的运行时错误
           *
           * 处理策略：
           *   1) console.warn 记录错误——但绝不携带用户文本（隐私红线 §9）
           *   2) 调用 finish()（幂等）完成清理+还原+resolve
           *   3) 不 reject——释放对用户必须"总是成功的"（文字消失 = 情感释放完成）
           */
          console.warn("[Exhale] release 异常，执行兜底清理（不影响用户体验）:", err);
          /* 兜底 finish 可能在 mirror 创建前就抛了，此时 cleanupRef 尚未挂载 */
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
