/**
 * 引擎门面 —— React 世界与引擎世界的唯一接缝（技术路线 §3 API 契约）。
 *
 * 本文件不 import React；React 侧只通过 hooks/useDissolveEffect 调用这里。
 * 职责：
 *   1) CSS 变量 → FxTheme 类型安全桥接（parseCssColor / readFxTheme）
 *   2) DissolveSpec 契约：调用方（React hook）准备光栅化结果与视口信息
 *   3) createDissolveEngine 工厂：编排 采样→时长→粒子→渲染 的全流程
 *   4) reduced-motion 降级：prefers-reduced-motion 时跳过粒子，1.2s 后回调完成
 *   5) 暂停/恢复/销毁 生命周期管理
 */

import { createNoise3D } from "./engine/noise";
import { buildCurlGrid, sampleCurl, type CurlGrid } from "./engine/windField";
import { ParticlePool, type PendingParticle, type StepParams } from "./engine/particles";
import { createGlRenderer, type GlRenderer, type FxTheme } from "./engine/glRenderer";
import { sampleInkPixels } from "./dissolve/sampling";
import { durationCap, deriveTiming, dNorm, makeDelayLife } from "./dissolve/timing";
import type { RasterResult } from "./dissolve/rasterize";

/* ============================================================
 * parseCssColor —— CSS 颜色字符串 → 归一化 RGB 三元组
 * ============================================================
 *
 * 支持两种格式（覆盖 getComputedStyle 的实际输出）：
 *   - #RRGGBB（设计令牌 tokens.css 中的原始值）
 *   - rgb(r, g, b)（getComputedStyle 返回的标准格式）
 *
 * 解析失败时回退暖灰 [0.85, 0.84, 0.88]——绝不抛错。
 * 理由：主题 CSS 变量缺失/格式错误不应阻止释放仪式运行，
 * 暖灰在明暗主题下都可接受。
 */
export function parseCssColor(s: string): [number, number, number] {
  /* 尝试 #RRGGBB（6 位 hex，不含 alpha 通道） */
  const hex = s.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    /* 用 / 255 保持与测试断言完全一致的精度 */
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  /* 尝试 rgb(r, g, b) 或 rgba(r, g, b, a)——getComputedStyle 的标准输出格式 */
  const rgb = s.trim().match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return [+rgb[1] / 255, +rgb[2] / 255, +rgb[3] / 255];
  /* 兜底：暖灰——主题解析失败不能毁掉释放仪式 */
  return [0.85, 0.84, 0.88];
}

/**
 * 从文档根读取 FxTheme（风格约束 §1.3 的 --color-fx-* 三件套契约）。
 * CSS 变量名与 Task 2 设计令牌对齐：--color-fx-ember / --color-fx-ash / --color-fx-glow。
 * 每个变量缺失时回退到硬编码默认值（与 tokens.css 的 dark 主题一致）。
 */
export function readFxTheme(): FxTheme {
  const cs = getComputedStyle(document.documentElement);
  return {
    ember: parseCssColor(cs.getPropertyValue("--color-fx-ember") || "#FFB37A"),
    ash:   parseCssColor(cs.getPropertyValue("--color-fx-ash")   || "#D9D7E0"),
    glow:  parseCssColor(cs.getPropertyValue("--color-fx-glow")  || "#FFD9A8"),
  };
}

/* ============================================================
 * DissolveSpec —— dissolve() 的输入契约
 * ============================================================ */

export interface DissolveSpec {
  /** 镜像光栅化结果（DOM 侧产出，含位图块 + 行几何）。 */
  raster: RasterResult;
  /** 镜像层在视口中的水平偏移（内容坐标 → 视口坐标的平移量）。 */
  viewportOffsetX: number;
  /** 镜像层在视口中的垂直偏移。 */
  viewportOffsetY: number;
  /** 镜像层的当前滚动位置。 */
  scrollTop: number;
  /** 用户输入的字符数——传给 durationCap 决定消散总时长。 */
  charCount: number;
  /** 主题色（ember/ash/glow 三色 ramp）。 */
  theme: FxTheme;
  /**
   * 燃烧扫掠起点（内容坐标 px，默认 0）。
   *
   * 调用方传可见区首行 yTop，使"风从用户看着的地方开始吹"：
   *   - sweepStartY 以上的行视为"已被风掠过"，yNorm=0 立即点燃（在视口外，无视觉冲突）
   *   - sweepStartY 以下的行按距离分配 delay，从可见区顶部开始逐行扫掠
   *
   * 典型传值：raster.lines.find(l => l.yTop >= mirrorScrollTop)?.yTop ?? 0
   */
  sweepStartY?: number;
  /**
   * 燃烧前沿推进回调（双参数版本）。
   *
   * @param frontierContentY - 前沿在内容坐标系的 y 位置（px），
   *   = sweepStartY + progress01 × (contentHeight - sweepStartY)
   * @param progress01 - 扫掠进度 ∈ [0, 1]，= clamp(simTime / Tsweep, 0, 1)。
   *   React 侧用 frontierContentY 计算多行 mask 比例，用 progress01 计算单行水平进度。
   *
   * 回调触发条件（避免高频 setState 抖动）：
   *   frontierContentY 增长 >4px 或 progress01 增长 >0.02
   *
   * 可选——测试或无 DOM 场景可省略。
   */
  onFrontier?: (frontierContentY: number, progress01: number) => void;
  /** 消散完成回调（所有粒子消亡或上下文丢失时触发）。 */
  onComplete: () => void;
}

/** dissolve() 返回的控制句柄。 */
export interface DissolveHandle {
  /** 加速收尾：压缩剩余 delay 与 life，使动画更快结束。 */
  accelerate(): void;
  /** 释放当前消散（取消 rAF，但不销毁渲染器——引擎可复用）。 */
  dispose(): void;
}

/** createDissolveEngine 返回的引擎接口。 */
export interface DissolveEngine {
  /** 空闲预热：编译 shader、分配 buffer——首次释放零卡顿（§4.1 步骤[0]）。 */
  prewarm(): void;
  /** 启动一次消散流程，返回控制句柄。 */
  dissolve(spec: DissolveSpec): DissolveHandle;
  /** 暂停动画循环（tab 切后台等场景）。 */
  pause(): void;
  /** 恢复动画循环。 */
  resume(): void;
  /** 彻底销毁引擎（释放 WebGL 资源，不可复用）。 */
  destroy(): void;
}

/* ============================================================
 * 物理常量（技术路线 §4.3 表；alpha.1 取中值，调参在 alpha.2 打磨）
 * ============================================================
 *
 * 终端漂移速度 ≈ W / c_d：
 *   水平 = windX / drag = 60 / 2 = 30 px/s（向右缓飘）
 *   垂直 = windY / drag = -15 / 2 = -7.5 px/s（向上微飘）
 * §4.3 修正后语义：风作为附加力直接加速粒子，阻力独立指数衰减。
 */
const PHYSICS: Omit<StepParams, "sampleWind"> = {
  windX: 60,              // 基础风 X（px/s²），向右——"释然"叙事
  windY: -15,             // 基础风 Y（px/s²），向上——灰烬轻扬
  curlStrength: 100,      // 湍流强度 k_c（curl noise 乘子）
  buoyancy: 60,           // 浮力 g_b（px/s²），向上
  buoyancyDecay: 1.1,     // 浮力衰减时间常数 τ_T（秒），~1.1s 冷却
  gravity: 14,            // 重力（px/s²），向下——微沉降
  drag: 2,                // Stokes 阻力系数 c_d（s⁻¹）
};

/* ============================================================
 * createDissolveEngine —— 引擎工厂
 * ============================================================ */

/**
 * 创建消散引擎。
 *
 * @param canvas  - 用于 WebGL 渲染的 canvas 元素
 * @param opts    - 配置选项
 *   - budget: 并发活跃粒子峰值上限（影响 GPU buffer 容量与采样总量换算）
 *   - reducedMotion: prefers-reduced-motion 标志——true 时跳过粒子，1.2s 淡出
 */
export function createDissolveEngine(
  canvas: HTMLCanvasElement,
  opts: { budget: number; reducedMotion: boolean },
): DissolveEngine {
  /**
   * 种子化噪声源——固定种子 20260612 保证每次释放的风场模式一致（可复现调试）。
   * 视觉上不需要随机——curl noise 本身就足够有机/非重复。
   */
  const noise = createNoise3D(20260612);

  /** WebGL 渲染器（懒初始化，prewarm 时创建；上下文丢失时可能为 null） */
  let renderer: GlRenderer | null = null;
  /** 粒子池（prewarm 时分配） */
  let pool: ParticlePool | null = null;
  /** 当前 rAF 句柄（0 = 无动画运行） */
  let raf = 0;
  /** 暂停标志（pause/resume 控制） */
  let paused = false;
  /** 上一帧的 performance.now() 时间戳（用于算 dt） */
  let lastT = 0;
  /** 模拟时间累计（秒），与 rAF 时钟独立——暂停时不推进 */
  let simTime = 0;

  /* 渲染用预分配打包数组——容量 = budget，运行时零扩容 */
  let packedPos: Float32Array;   // 位置：交错 [x0,y0, x1,y1, …]，长度 budget×2
  let packedU: Float32Array;     // 生命周期进度 u，长度 budget
  let packedSize: Float32Array;  // 点径，长度 budget
  let packedColor: Float32Array; // RGB 归一化，长度 budget×3

  /**
   * 确保渲染器可用：上下文丢失或未建则尝试创建。
   * 返回 true 表示渲染器就绪；false 表示 WebGL 完全不可用。
   * 异常被吞掉——WebGL 不可用不应阻止引擎启动（走淡出降级路径）。
   */
  function ensureRenderer(): boolean {
    if (renderer && !renderer.isContextLost()) return true;
    try {
      renderer?.destroy();
      renderer = createGlRenderer(canvas, opts.budget);
    } catch {
      renderer = null;
    }
    return renderer !== null;
  }

  return {
    /* ── prewarm：空闲时预热，首次释放零卡顿 ── */
    prewarm() {
      ensureRenderer();
      pool = new ParticlePool(opts.budget);
      /* 预分配打包数组（与粒子池容量对齐） */
      packedPos   = new Float32Array(opts.budget * 2);
      packedU     = new Float32Array(opts.budget);
      packedSize  = new Float32Array(opts.budget);
      packedColor = new Float32Array(opts.budget * 3);
    },

    /* ── dissolve：启动一次消散流程 ── */
    dissolve(spec) {
      /*
       * reduced-motion 降级路径（§7.5 统一 1.2s 口径）：
       *   - prefers-reduced-motion 为 true
       *   - 渲染器不可用（WebGL 完全缺失）
       *   - 未调用 prewarm（pool 为 null）
       * 以上任一条件满足时，跳过粒子动画，1.2s 后回调 onComplete。
       * 淡出效果由 React 侧 CSS transition 承担（opacity 1→0，1.2s ease-out）。
       */
      if (opts.reducedMotion || !ensureRenderer() || !pool) {
        const t = setTimeout(spec.onComplete, 1200);
        return { accelerate: () => {}, dispose: () => clearTimeout(t) };
      }

      const rend = renderer!;
      /* 设置主题色（shader uniform）并调整视口尺寸 */
      rend.setTheme(spec.theme);
      rend.resize();

      /* ── 采样 + 时长模型：把光栅块变成带 delay/life 的待激活粒子 ── */

      /** 消散总时长（秒），由字数决定（4s–10s） */
      const T = durationCap(spec.charCount);
      /** 寿命上限与扫掠时长（由恒等式收口三参数） */
      const { Lmax, Tsweep } = deriveTiming(T);
      /** 内容包围盒宽度（钳制 ≥1 防除零） */
      const cw = Math.max(spec.raster.contentWidth, 1);
      /** 内容包围盒高度 */
      const ch = Math.max(spec.raster.contentHeight, 1);

      /*
       * 燃烧扫掠起点（Defect 4 修复：风从你看着的地方开始吹）。
       *
       * sweepStartY = 调用方传入的可见区首行 yTop（内容坐标 px）。
       * 作用：
       *   - line.yTop < startY 的行（用户已滚过的"上方已读行"）→ yNorm=0 立即点燃
       *     这些行在视口外（scrollTop 以上），即使 delay=0 也无视觉冲突
       *   - line.yTop >= startY 的行 → yNorm ∈ [0, 1]，按距起点的比例分配 delay
       *     从用户当前看到的第一行开始，逐行向下扫掠
       *
       * 旧逻辑用 lineIndex/(lineCount-1)：对未滚动短文本正确，但长文本滚到中部时
       * 前沿从第 0 行（文档顶部、视口上方）开始，粒子云出现在页面顶端与可见文字脱节。
       */
      const startY = spec.sweepStartY ?? 0;
      const rasterLines = spec.raster.lines;
      const lineCount = rasterLines.length;
      /**
       * maxScore = 0.4（x 权重）+ 1.4（y 权重，仅多行时启用）。
       * 单行时 maxScore=0.4，dNorm 退化为纯横向 0.4·xNorm / 0.4 = xNorm。
       */
      const maxScore = 0.4 + (lineCount > 1 ? 1.4 : 0);

      /**
       * 扫掠跨度（双向扩散版）：取起点到首行/末行两个方向距离的较大者（分母防 0）。
       *
       * 验收复测发现：上方已读行若统一 yNorm=0 会"同时点燃"，粒子瞬间铺满
       * 视口上半部，缺乏渐进感。改为以 startY 为圆心向上下两个方向荡开
       * （yNorm = |yTop − startY| / sweepSpan）——"风从你看着的地方荡开涟漪"，
       * 上方行也按距离梯次点燃，视觉叙事更治愈。
       * 提前算好（不依赖 per-pixel 数据），避免在内层循环重复计算。
       */
      const firstLineY = lineCount > 0 ? rasterLines[0].yTop : 0;
      const lastLineY = lineCount > 0 ? rasterLines[lineCount - 1].yTop : 0;
      const sweepSpan = Math.max(startY - firstLineY, lastLineY - startY, 1e-6);

      /** 随机源（Math.random，注入式便于未来测试确定性化） */
      const rand = Math.random;
      /** 待激活粒子列表（采样完成后一次性入队） */
      const pendings: PendingParticle[] = [];

      /*
       * 并发预算 → 总量预算换算（§5 裁决）：
       *   N_total ≈ N_concurrent × (T_sweep + L_avg) / L_avg
       * 其中 L_avg = 0.775 × L_max（生命周期均匀分布 [0.55, 1.0] 的中点 × Lmax）。
       * 总量可远大于并发——因为粒子死亡后槽位会被回收给后续波次。
       */
      const Lavg = 0.775 * Lmax;
      const totalBudget = Math.floor(opts.budget * (Tsweep + Lavg) / Lavg);

      /* 逐块采样 → 逐粒子赋 delay/life */
      for (const block of spec.raster.blocks) {
        /*
         * per-block budget = 总量预算 × (块 CSS 高度 / 内容总高度)。
         * blockCssH = block.pixels.height / block.scale（位图高度 → CSS 高度）。
         */
        const blockCssH = block.pixels.height / block.scale;
        const sampled = sampleInkPixels(block.pixels, {
          stride: 3,  // alpha.1 固定 k=3（普通桌面档）；性能分级在 beta.1
          budget: Math.max(1, Math.floor(totalBudget * blockCssH / ch)),
          random: rand,
        });

        for (let i = 0; i < sampled.count; i++) {
          /* 位图坐标 → 内容坐标（CSS px） */
          const cx = block.originX + sampled.x[i] / block.scale;
          const cy = block.originY + sampled.y[i] / block.scale;

          /*
           * 修正案 C：用二分/线性扫描在 raster.lines 中定位 lineIndex。
           * lines 按 yTop 升序排列（rasterizeMirror 保证），
           * 找到 cy 落入的行（cy >= line.yTop && cy < line.yTop + line.height），
           * 未命中时取最近行（容错：采样抖动可能超出行边界几像素）。
           */
          let lineIndex = 0;
          if (lineCount > 1) {
            /* 线性扫描（行数通常 <100，不需要二分；alpha.1 简单实现优先） */
            for (let li = 0; li < lineCount; li++) {
              if (rasterLines[li].yTop + rasterLines[li].height > cy) {
                lineIndex = li;
                break;
              }
              lineIndex = li; // cy 超过所有行底部时取最后一行
            }
          }

          /**
           * yNorm：基于 sweepStartY 的扫掠进度归一化（Defect 4 修复）。
           *
           * 旧算法：lineIndex / (lineCount - 1) —— 始终从第 0 行开始。
           * 新算法（双向扩散）：以 startY 为圆心，按 |yTop − startY| 距离归一化：
           *   - 上方已读行与下方未读行都按距离梯次点燃，"涟漪从你看着的地方荡开"
           *   - lineCount=1 → yNorm=0（单行纯横向，与修复前一致）
           *
           * sweepSpan 在循环外预算（见上方），分母防零保证不除零。
           */
          const yNorm = lineCount > 1
            ? Math.abs(rasterLines[lineIndex].yTop - startY) / sweepSpan
            : 0;
          /** xNorm：水平位置归一化（0=最左，1=最右） */
          const xNorm = cx / cw;
          /** d_norm：燃烧前沿评分归一化 ∈ [0, 1] */
          const dn = dNorm(xNorm, yNorm, maxScore);

          const { delay, life } = makeDelayLife(dn, Tsweep, Lmax, rand, rand);
          pendings.push({
            /*
             * 内容坐标 → 视口坐标：
             *   x = viewportOffsetX + cx（水平无滚动）
             *   y = viewportOffsetY + (cy − scrollTop)（减去滚动偏移）
             */
            x: spec.viewportOffsetX + cx,
            y: spec.viewportOffsetY + (cy - spec.scrollTop),
            delay,
            life,
            size: 3 * 1.4, // s₀ ≈ k×dpr 略大盖住采样间隙；dpr 缩放在 shader 内
            r: sampled.r[i],
            g: sampled.g[i],
            b: sampled.b[i],
          });
        }
      }

      /* 一次性入队全部待激活粒子（pool 内部按 delay 升序排列） */
      pool.enqueue(pendings);

      /* ── rAF 动画循环 ── */
      simTime = 0;
      lastT = performance.now();
      /**
       * 燃烧前沿 y 坐标（内容坐标系），增长超 4px 才回调——避免高频回调抖动。
       * 初始值设为 startY：前沿从可见区首行开始（Defect 4 修复）。
       */
      let frontierY = startY;
      /** 上次回调的 progress01 值——增长 >0.02 时回调（单行场景触发条件） */
      let lastProgress = 0;

      /*
       * 风场采样闭包：每帧按需重建 curl 网格（时间驱动），
       * 闭包缓存 gridT 避免同一帧内多次重建。
       */
      const stepParams: StepParams = {
        ...PHYSICS,
        sampleWind: (() => {
          let grid: CurlGrid | null = null;
          /** 上次重建网格的模拟时间（用于判断是否需要重建） */
          let gridT = -1;
          return (x: number, y: number, out: { vx: number; vy: number }) => {
            if (gridT !== simTime) {
              /*
               * 修正案 D 注释：每帧 buildCurlGrid 产生 ~19KB 垃圾（T5 审查 advisory）。
               * 当前不做缓冲池优化（避免改 windField API），留给 alpha.2。
               * 优化方案：预分配 Float32Array 双缓冲，buildCurlGrid 接受输出参数。
               */
              grid = buildCurlGrid(noise, {
                x0: 0,
                y0: 0,
                width: canvas.clientWidth || 1,
                height: canvas.clientHeight || 1,
                cellSize: 24,       // 粗网格单元 24px（§14-14 裁决）
                baseFreq: 0.003,    // 低频 → 大尺度柔和涡旋
                octaves: 3,         // 3 八度给灰烬细碎抖动
                eps: 2,             // 中心差分步长 2px
                time: simTime,
                timeScale: 0.2,     // 场演化 0.2×实时——缓慢飘移
              });
              gridT = simTime;
            }
            sampleCurl(grid!, x, y, out);
          };
        })(),
      };

      /** rAF 循环主体 */
      const loop = (now: number) => {
        /*
         * 暂停处理：跳过模拟，只推 lastT（防止恢复时出现巨大 dt 瞬移）。
         */
        if (paused) {
          lastT = now;
          raf = requestAnimationFrame(loop);
          return;
        }

        const dt = (now - lastT) / 1000;
        lastT = now;
        /* 模拟时间推进（钳制 ≤33ms，防切后台回来的巨大 dt） */
        simTime += Math.min(dt, 0.033);

        /* 物理积分一帧 */
        pool!.step(dt, stepParams);

        /*
         * 燃烧前沿回调（Defect 4 修复：前沿从 startY 开始推进）。
         *
         * progress01 = clamp(simTime / Tsweep, 0, 1)：扫掠进度 0→1
         * frontierContentY = min(ch, startY + progress01 × sweepSpan)：
         *   按双向扩散的【向下波速】推进（行点燃时刻 = |yTop−startY|/sweepSpan×Tsweep，
         *   故向下前沿位置 = startY + progress×sweepSpan）——mask 擦除必须与
         *   可见区行的实际点燃时刻同速，否则文字消失与粒子点燃脱节。
         *
         * 回调触发条件（双门槛，取任一满足即回调）：
         *   - frontierContentY 增长 >4px（多行场景主要触发条件）
         *   - progress01 增长 >0.02（单行场景——contentY 变化小但进度在走）
         * 两个门槛同时守卫，避免高频 React setState 抖动。
         */
        const progress01 = Tsweep > 0 ? Math.min(1, simTime / Tsweep) : 1;
        const newFrontier = Math.min(ch, startY + progress01 * sweepSpan);
        if (newFrontier > frontierY + 4 || progress01 > lastProgress + 0.02) {
          frontierY = newFrontier;
          lastProgress = progress01;
          spec.onFrontier?.(frontierY, progress01);
        }

        /*
         * 打包活跃粒子（age>0 且 age<life）→ 上传 → 绘制。
         * 只打包"可见"粒子：未激活（age≤0）和已死亡（age≥life）跳过，
         * 节省 GPU 带宽。u = clamp(age/life, 0, 1) 作为生命周期进度。
         */
        let n = 0;
        const p = pool!;
        for (let s = 0; s < p.capacity; s++) {
          /* 未激活或已死亡的粒子不渲染（u<0 或 u≥1 在 shader 中 alpha=0） */
          if (p.age[s] <= 0 || p.age[s] >= p.life[s]) continue;
          packedPos[n * 2]     = p.posX[s];
          packedPos[n * 2 + 1] = p.posY[s];
          packedU[n]           = Math.min(p.age[s] / p.life[s], 1);
          packedSize[n]        = p.size[s];
          packedColor[n * 3]     = p.color[s * 3];
          packedColor[n * 3 + 1] = p.color[s * 3 + 1];
          packedColor[n * 3 + 2] = p.color[s * 3 + 2];
          n++;
        }
        /* 上传静态属性（size/color 的活跃段）+ 绘制动态属性（pos/u） */
        rend.uploadStatic(packedSize, packedColor, n);
        rend.draw(packedPos, packedU, n);

        /*
         * 终止条件：
         *   - 上下文丢失 → 直接完成（释放不可逆，§3 转移守卫）
         *   - 粒子池结束 → 正常完成（无存活也无待激活）
         */
        if (rend.isContextLost() || pool!.isFinished()) {
          cancelAnimationFrame(raf);
          raf = 0;
          spec.onComplete();
          return;
        }
        raf = requestAnimationFrame(loop);
      };

      raf = requestAnimationFrame(loop);

      return {
        /** 加速收尾（用户轻点或提前结束）：压缩 delay/life，factor=0.4 */
        accelerate() { pool?.accelerate(0.4); },
        /** 释放当前消散（取消 rAF，渲染器不销毁——可复用） */
        dispose() {
          if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
          }
        },
      };
    },

    /* ── pause/resume：暂停/恢复动画循环 ── */
    pause()  { paused = true; },
    resume() { paused = false; },

    /* ── destroy：彻底销毁引擎 ── */
    destroy() {
      if (raf) cancelAnimationFrame(raf);
      renderer?.destroy();
      renderer = null;
    },
  };
}
