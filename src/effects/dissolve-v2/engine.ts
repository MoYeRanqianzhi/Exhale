/**
 * 消散特效 v2 —— 引擎门面（保持 v1 DissolveSpec API，内部全换闭式位移场架构）。
 *
 * 唯一规格口径：docs/plan/2026-06-13-dissolve-v2-design.md
 *   - §4 集成与降级（API 保留 / 时钟重映射 / 降级触发器 / 资源复用 / 并发=1）
 *   - §2 渲染管线（底图纹理+共享量化擦除 / 双 draw / CPU 二分）
 *   - §3 参数表（字号缩放 / 三档预设）
 *   - §1.5 时长体系（timing.ts 唯一事实源）
 *
 * 职责：
 *   1) CSS 变量 → FxTheme 类型安全桥接（parseCssColor / readFxTheme）
 *   2) DissolveSpec 契约（hooks 唯一接口）
 *   3) createDissolveEngine 工厂：编排 光栅化结果→bake→renderer→rAF 全流程
 *   4) 时钟管理：t_rel 双精度重定基（防 fp32 漂移 §1 GLSL 注释）
 *   5) 降级触发器：p75>22ms → 下次 k 升档，结果存 sessionStorage（裁决 V2-10）
 *   6) prewarm / pause / resume / destroy 生命周期
 *   7) reduced-motion / WebGL 不可用 → 1.2s 淡出降级路径
 *
 * 设计约束：
 *   - 隐私红线 §9：throw/console 不得携带用户文本
 *   - 并发=1（裁决 V2-9）：状态机已禁止 releasing 中再释放
 *   - GL 资源单套复用（裁决 V2-9）：renderer 跨 dissolve 保留
 *   - 释放期锁滚动（裁决 V2-7）：textarea 本就 readOnly，此处不额外处理
 */

import { createNoise3D } from "../engine/noise";
import { durationCap, deriveTiming } from "../dissolve/timing";
import type { RasterResult } from "../dissolve/rasterize";
import {
  DEFAULT_PARAMS,
  scaleForFont,
  maxDisplacement,
  type V2Params,
} from "./formulas";
import { bake, type BakeResult } from "./bake";
import { createV2Renderer, type V2Renderer } from "./renderer";

/* ====================================================================== *
 * FxTheme —— 主题色三件套（从 v1 glRenderer.ts 搬迁至此，v2 唯一定义点）
 * ====================================================================== */

/**
 * 特效主题色（--color-fx-ember/ash/glow 三件套，裁决 V2-8）。
 *
 * ember：辉光色（燃烧前沿发光）
 * ash：灰烬色（飘散阶段的终态颜色）
 * glow：预燃辉光色（底图 Phase 1 辉光——目前 renderer 通过 ember 承载，
 *        glow 保留为 FxTheme 契约的一部分以便未来分离）
 *
 * 归一化 RGB [0,1]³。
 */
export interface FxTheme {
  ember: [number, number, number];
  ash: [number, number, number];
  glow: [number, number, number];
}

/* ====================================================================== *
 * parseCssColor —— CSS 颜色字符串 → 归一化 RGB 三元组
 * ====================================================================== */

/**
 * CSS 颜色字符串 → 归一化 RGB 三元组（从 v1 index.ts 搬迁，逻辑不变）。
 *
 * 支持两种格式（覆盖 getComputedStyle 的实际输出）：
 *   - #RRGGBB（设计令牌 tokens.css 中的原始值）
 *   - rgb(r, g, b) / rgba(r, g, b, a)（getComputedStyle 返回的标准格式）
 *
 * 解析失败时回退暖灰 [0.85, 0.84, 0.88]——绝不抛错。
 * 理由：主题 CSS 变量缺失/格式错误不应阻止释放仪式运行。
 */
export function parseCssColor(s: string): [number, number, number] {
  /* 尝试 #RRGGBB（6 位 hex，不含 alpha 通道） */
  const hex = s.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  /* 尝试 rgb(r, g, b) 或 rgba(r, g, b, a) */
  const rgb = s.trim().match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return [+rgb[1] / 255, +rgb[2] / 255, +rgb[3] / 255];
  /* 兜底：暖灰——主题解析失败不能毁掉释放仪式 */
  return [0.85, 0.84, 0.88];
}

/**
 * 从文档根读取 FxTheme（§1.3 的 --color-fx-* 三件套契约）。
 * CSS 变量名与设计令牌对齐；每个变量缺失时回退到硬编码默认值（dark 主题）。
 */
export function readFxTheme(): FxTheme {
  const cs = getComputedStyle(document.documentElement);
  return {
    ember: parseCssColor(cs.getPropertyValue("--color-fx-ember") || "#FFB37A"),
    ash: parseCssColor(cs.getPropertyValue("--color-fx-ash") || "#D9D7E0"),
    glow: parseCssColor(cs.getPropertyValue("--color-fx-glow") || "#FFD9A8"),
  };
}

/* ====================================================================== *
 * DissolveSpec —— dissolve() 的输入契约（v2 版本，保持 hooks 兼容）
 * ====================================================================== */

/**
 * dissolve() 输入契约。
 *
 * v2 变更（相对 v1）：
 *   - onFrontier 改为可选（底图自擦除，不再需要 DOM mask 同步）
 *   - 新增 fontSizeDevPx（bake 的参数缩放需要字号信息）
 *   - sweepStartY 已存在（v1 缺陷修复后加入，此处保留）
 */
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
   * 调用方传可见区首行 yTop，使"风从用户看着的地方开始吹"。
   */
  sweepStartY?: number;
  /**
   * 字号（设备像素）——bake 的 fontSizeDevPx 参数。
   *
   * 由 hooks 层计算：parseFloat(getComputedStyle(textarea).fontSize) * dpr。
   * 用于 scaleForFont 缩放 V_w/g_b/σ_v 和派生 ℓ_L / λ_e。
   */
  fontSizeDevPx: number;
  /**
   * 燃烧前沿推进回调（v2 中可选——底图自擦除无需 DOM mask 同步）。
   *
   * @param frontierContentY - 前沿在内容坐标系的 y 位置（px）
   * @param progress01 - 扫掠进度 ∈ [0, 1]
   */
  onFrontier?: (frontierContentY: number, progress01: number) => void;
  /** 消散完成回调（所有粒子消亡或上下文丢失时触发）。 */
  onComplete: () => void;
}

/** dissolve() 返回的控制句柄。 */
export interface DissolveHandle {
  /** 加速收尾：时钟倍速 ×2.5（闭式天然支持——§4 时钟重映射）。 */
  accelerate(): void;
  /** 释放当前消散（取消 rAF，但不销毁渲染器——引擎可复用）。 */
  dispose(): void;
}

/** createDissolveEngine 返回的引擎接口。 */
export interface DissolveEngine {
  /** 空闲预热：编译 shader、分配 buffer——首次释放零卡顿。 */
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

/* ====================================================================== *
 * 降级触发器常量（裁决 V2-10）
 * ====================================================================== */

/** sessionStorage 键——存储上次释放的帧时间 p75（ms）。白名单键，隐私安全。 */
const PERF_KEY = "exhale.perf";

/** 帧时间阈值（ms）：p75 超过此值则下次释放 k 升档（降低粒子量保帧率）。 */
const FRAME_TIME_THRESHOLD_MS = 22;

/** 默认粒子上限——桌面 300k / 移动 100k（§3）。
 * v2 首版简化：通过 UA 判断移动端（navigator.maxTouchPoints），无需精确 GPU 分级。 */
function defaultParticleCap(): number {
  /* 移动端判定：触控点 > 0（iPad / Android / iPhone） */
  const isMobile = typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
  return isMobile ? 100_000 : 300_000;
}

/* ====================================================================== *
 * createDissolveEngine —— 引擎工厂
 * ====================================================================== */

/**
 * 创建 v2 消散引擎。
 *
 * @param canvas  - 用于 WebGL 渲染的 canvas 元素（全屏 overlay）
 * @param opts    - 配置选项
 *   - budget: 粒子并发上限（默认 defaultParticleCap()）
 *   - reducedMotion: prefers-reduced-motion 标志
 */
export function createDissolveEngine(
  canvas: HTMLCanvasElement,
  opts: { budget?: number; reducedMotion: boolean },
): DissolveEngine {
  /** 粒子上限（§3 桌面 300k / 移动 100k） */
  const cap = opts.budget ?? defaultParticleCap();

  /** WebGL 渲染器（prewarm 时创建；上下文丢失/不可用时为 null） */
  let renderer: V2Renderer | null = null;

  /** 当前 rAF 句柄（0 = 无动画运行） */
  let raf = 0;

  /** 暂停标志（pause/resume 控制） */
  let paused = false;

  /**
   * 双精度时钟偏移（§4 / §1 GLSL 注释：t_rel 每次释放重定基，防 fp32 漂移）。
   * 每次 dissolve() 时设为 performance.now()，之后 t_rel = (now - t0) / 1000。
   * GPU 接收 float uT = fp32，但 t_rel 从 0 开始且 < 15s，fp32 精度 ~0.001ms，
   * 远优于使用绝对 performance.now()（可达数小时，精度退化到 ~0.1ms）。
   */
  let t0 = 0;

  /** 暂停期间冻结的 t_rel 快照（resume 时重新定基以消除暂停时长） */
  let pausedTrel = 0;

  /** 时钟倍速因子（accelerate() 设为 2.5——§4 闭式天然支持时钟重映射） */
  let speedFactor = 1;

  /**
   * 帧时间采样（降级触发器 §4 / 裁决 V2-10）。
   * 每次释放期间采集 rAF 帧间隔，释放结束后计算 p75 存入 sessionStorage。
   * 下次释放时读取——若 p75>22ms 则 k 升档（bake cap 减半）。
   */
  let frameTimes: number[] = [];

  /**
   * 确保渲染器可用：未建或上下文丢失时尝试创建。
   * 返回 true 表示就绪；false 表示 WebGL 完全不可用。
   */
  function ensureRenderer(): boolean {
    if (renderer && !renderer.isContextLost()) return true;
    try {
      renderer?.destroy();
      renderer = createV2Renderer(canvas, cap);
    } catch {
      renderer = null;
    }
    return renderer !== null;
  }

  /**
   * 从 sessionStorage 读取上次释放的帧时间 p75 是否超标（裁决 V2-10）。
   * 超标则返回 true → bake 时 cap 减半（k 升档为 2）。
   */
  function shouldDegrade(): boolean {
    try {
      const raw = sessionStorage.getItem(PERF_KEY);
      if (!raw) return false;
      return parseFloat(raw) > FRAME_TIME_THRESHOLD_MS;
    } catch {
      /* sessionStorage 不可用（隐私模式/iframe 限制）——不降级 */
      return false;
    }
  }

  /**
   * 释放结束后，将采样帧时间的 p75 存入 sessionStorage（裁决 V2-10）。
   * 静态架构不做飞行中降级——仅影响下次释放。
   */
  function savePerfMetric(): void {
    if (frameTimes.length < 5) return; /* 采样太少不可靠 */
    /* 计算 p75 */
    const sorted = frameTimes.slice().sort((a, b) => a - b);
    const idx75 = Math.floor(sorted.length * 0.75);
    const p75 = sorted[idx75];
    try {
      sessionStorage.setItem(PERF_KEY, p75.toFixed(1));
    } catch {
      /* 写失败静默——不影响功能 */
    }
  }

  return {
    /* ── prewarm：空闲预热，首次释放零卡顿（§4.1 步骤[0]） ── */
    prewarm() {
      ensureRenderer();
    },

    /* ── dissolve：启动一次消散流程 ── */
    dissolve(spec) {
      /*
       * 降级路径（§4 / §7.5 统一 1.2s 口径）：
       *   - prefers-reduced-motion
       *   - 渲染器不可用（WebGL 缺失）
       * 以上任一条件满足 → 跳过粒子动画，1.2s 后回调 onComplete。
       */
      if (opts.reducedMotion || !ensureRenderer()) {
        const t = setTimeout(spec.onComplete, 1200);
        return { accelerate: () => {}, dispose: () => clearTimeout(t) };
      }

      const rend = renderer!;

      /* ── 1. 时域参数（§1.5 timing.ts 唯一事实源） ── */

      /** 消散总时长（s），由字数决定（4s–10s） */
      const T = durationCap(spec.charCount);
      /** 寿命上限与扫掠时长（恒等式收口） */
      const { Lmax, Tsweep } = deriveTiming(T);

      /* ── 2. 参数缩放（§3 字号 ∝ F/32 缩放） ── */

      /* dpr 钳制 ≤2，与 rasterize.ts 保持一致（§6 约束） */
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      /** 字号的 CSS px 值（hooks 传入的是设备像素，此处除 dpr 恢复） */
      const fontCssPx = spec.fontSizeDevPx / dpr;
      /** 按字号缩放后的参数（CSS px 域） */
      const scaledParams = scaleForFont(DEFAULT_PARAMS, fontCssPx);

      /* ── 3. 烘焙带计算（§2 长文本分带） ── */

      /** 位移上界（CSS px 域）——视口外缓冲带宽度 */
      const maxDisp = maxDisplacement(scaledParams, Lmax);
      /** 位移上界（设备像素域） */
      const maxDispDev = maxDisp * dpr;

      /* ── 4. 光栅化结果 → 合并位图（bake 需要单一位图输入） ── */

      const raster = spec.raster;
      const blocks = raster.blocks;

      /*
       * 合并位图策略：
       *   rasterize.ts 按行分块（每块 ≤4096px 物理高），输出多个 RasterBlock。
       *   bake() 需要单一位图。将所有 blocks 合并到一张大位图中，
       *   同时将行几何从内容坐标 CSS px 转换到设备像素域。
       *
       *   如果没有 blocks（空内容），走降级路径。
       */
      if (blocks.length === 0) {
        /* 空内容——立即完成（与 v1 行为一致） */
        const t = setTimeout(spec.onComplete, 100);
        return { accelerate: () => {}, dispose: () => clearTimeout(t) };
      }

      /*
       * 坐标管线修正——统一到画布设备像素坐标系。
       *
       * 核心思路：创建与 canvas 同尺寸的位图（RGBA），将每个光栅化块
       * 放置到其在 canvas 中的正确位置。这样位图像素 (x,y) 与
       * canvas 设备像素 (x,y) 完全一致，着色器的 NDC 映射：
       *   ndc = (pixPos + 0.5) * uInvRes * 2 - 1
       * 无需任何后处理即可正确工作。
       *
       * 旧代码的三处坐标不匹配：
       *   1. bake 输出的像素位置是「合并位图局部坐标」，
       *      着色器却期望「画布全局设备像素坐标」
       *   2. lines.yTop 保持内容坐标 CSS px，而合并位图用累加偏移
       *   3. 底图纹理尺寸 ≠ 画布尺寸，UV 映射错位
       */

      /* 画布设备像素尺寸（renderer.resize() 已钉死） */
      const canvasW = canvas.width;
      const canvasH = canvas.height;

      /* 光栅化块共享同一 scale（= 钳制后的 dpr） */
      const scale = blocks[0].scale;

      /* 创建画布尺寸的位图（大部分透明，仅文字区域有像素） */
      /* 内存开销：1920×1080@2x ≈ 16MB RGBA8，消散动画几秒内释放，可接受 */
      const mergedData = new Uint8ClampedArray(canvasW * canvasH * 4);

      /*
       * 将每个光栅化块放置到其在画布中的正确位置。
       *
       * 块的 originX/originY 是内容坐标 CSS px，需要转换为画布设备像素：
       *   dstX = originX × scale + viewportOffsetX × dpr
       *   dstY = (originY − scrollTop) × scale + viewportOffsetY × dpr
       *
       * 解释：
       *   - originX × scale：内容坐标 → 设备像素
       *   - − scrollTop：内容坐标 → 相对于可视区顶部
       *   - + viewportOffsetY × dpr：可视区偏移 → 画布坐标
       *     （viewportOffsetX/Y 已是 CSS px，×dpr 转设备像素）
       */
      for (const b of blocks) {
        const srcW = b.pixels.width;
        const srcH = b.pixels.height;
        /* 块左上角在画布设备像素坐标中的位置 */
        const dstX = Math.round(b.originX * scale + spec.viewportOffsetX * dpr);
        const dstY = Math.round(
          (b.originY - spec.scrollTop) * scale + spec.viewportOffsetY * dpr,
        );

        /* 逐行复制，自然裁剪到画布边界 */
        for (let row = 0; row < srcH; row++) {
          const canvasY = dstY + row;
          if (canvasY < 0 || canvasY >= canvasH) continue; /* 垂直裁剪 */

          const srcStart = row * srcW * 4;
          /* 水平裁剪：计算实际复制范围 */
          const clipLeft = Math.max(0, -dstX);      /* 左侧被裁掉的像素数 */
          const clipRight = Math.max(0, dstX + srcW - canvasW); /* 右侧溢出 */
          const copyPixels = srcW - clipLeft - clipRight;
          if (copyPixels <= 0) continue; /* 完全在画布外 */

          const srcOffset = srcStart + clipLeft * 4;
          /* 目标起始位置：canvasY 行 + 水平起点 max(0, dstX) */
          const dstStart = (canvasY * canvasW + Math.max(0, dstX)) * 4;
          mergedData.set(
            b.pixels.data.subarray(srcOffset, srcOffset + copyPixels * 4),
            dstStart,
          );
        }
      }

      /*
       * 行几何转换：内容坐标 CSS px → 画布设备像素坐标。
       *
       * 与块放置使用完全相同的坐标变换，保证 bake 的 d_macro
       * 计算（依赖 lines 的 y 位置进行归一化）与像素位置在同一空间。
       *
       * 旧代码仅做 yTop × scale，缺少 scrollTop 偏移和 viewportOffset，
       * 导致 bake 的 y_norm 与实际像素 y 错位。
       */
      const linesDevPx = raster.lines.map((l) => ({
        yTop: (l.yTop - spec.scrollTop) * scale + spec.viewportOffsetY * dpr,
        height: l.height * scale,
      }));

      /*
       * sweepStartY 转画布设备像素坐标（与行几何同一空间）。
       * sweepStartY 是内容坐标 CSS px，需要相同的坐标变换。
       */
      const sweepStartYDev =
        ((spec.sweepStartY ?? 0) - spec.scrollTop) * scale +
        spec.viewportOffsetY * dpr;

      /*
       * 视口带 = 整个画布高度。
       *
       * 由于位图现在就是画布尺寸，像素只会出现在画布范围内，
       * 不需要额外的分带裁剪——bake 的 viewportBand 设为全画布即可。
       */
      const viewportYMin = 0;
      const viewportYMax = canvasH;

      /* ── 5. 降级触发器检查（裁决 V2-10） ── */
      const degraded = shouldDegrade();
      const effectiveCap = degraded ? Math.floor(cap / 2) : cap;

      /* ── 6. 噪声源（固定种子保可复现——视觉不需要随机） ── */
      const noise = createNoise3D(20260613);

      /* ── 7. CPU 烘焙（§2 管线——同步执行，~20-50ms，点击交互掩蔽） ── */
      /*
       * 传入画布尺寸的位图——bake 输出的 aPos 直接是画布设备像素坐标，
       * 着色器 NDC 映射 (pixPos + 0.5) * uInvRes * 2 - 1 无需后处理。
       *
       * taBitmap 也是画布尺寸（width × height = canvasW × canvasH），
       * 与底图纹理 1:1 对应——UV 采样不错位。
       */
      let bakeResult: BakeResult;
      try {
        bakeResult = bake({
          pixels: { data: mergedData, width: canvasW, height: canvasH },
          lines: linesDevPx,
          sweepStartY: sweepStartYDev,
          Tsweep,
          Lmax,
          fontSizeDevPx: spec.fontSizeDevPx,
          cap: effectiveCap,
          viewportBand: { yMin: viewportYMin, yMax: viewportYMax },
          noise,
          random: Math.random,
        });
      } catch (err) {
        /* 烘焙失败——走降级路径（不泄漏用户文本） */
        console.warn("[Exhale v2] bake 失败，走降级路径:", err);
        const t = setTimeout(spec.onComplete, 1200);
        return { accelerate: () => {}, dispose: () => clearTimeout(t) };
      }

      /* ── 8. 构建底图 ImageData（renderer.uploadBake 需要） ── */
      /*
       * 底图 = 画布尺寸的光栅化位图（RGBA8）。
       * 画布尺寸使得 UV 0→1 与画布设备像素 1:1 映射，
       * 底图着色器 texture2D(uBaseTex, vUV) 正确采样。
       * renderer 用 UNPACK_PREMULTIPLY_ALPHA_WEBGL 上传时自动转预乘。
       */
      const baseImageData = new ImageData(mergedData, canvasW, canvasH);

      /* ── 9. 参数转设备像素域（renderer uniform 需要 ×dpr） ── */
      const devParams: V2Params = {
        ...scaledParams,
        windX: scaledParams.windX * dpr,
        windY: scaledParams.windY * dpr,
        gB: scaledParams.gB * dpr,
        sigmaV: scaledParams.sigmaV * dpr,
        ellL: scaledParams.ellL * dpr,
        ellH: scaledParams.ellH * dpr,
        /* lambdaE 已在设备像素域（bake 也用，但 renderer uniform 不需要它） */
        /* tGlow / 时间常数不需要 ×dpr（时间域不变） */
      };

      /* ── 10. resize + 上传到 GPU ── */
      rend.resize();
      rend.uploadBake(bakeResult, baseImageData, devParams, Tsweep, Lmax);

      /* ── 11. rAF 动画循环 ── */

      /* 重置时钟（§4：每次释放重定基） */
      t0 = performance.now();
      speedFactor = 1;
      paused = false;
      frameTimes = [];
      let lastFrameTime = t0;

      /** 终止时钟：所有粒子死亡 + 0.5s 余量（§4 end condition） */
      const endT = Tsweep + Lmax + 0.5;

      const loop = (now: number) => {
        /* 帧时间采样（降级触发器 §4） */
        const dt = now - lastFrameTime;
        lastFrameTime = now;
        if (dt > 0 && dt < 200) {
          /* 过滤异常大帧间隔（切后台回来等情况） */
          frameTimes.push(dt);
        }

        /* 暂停处理：跳过渲染，保持 raf 循环（resume 时重新定基） */
        if (paused) {
          raf = requestAnimationFrame(loop);
          return;
        }

        /* 计算 t_rel（双精度——§4 时钟重映射 + 加速因子） */
        const tRel = ((now - t0) / 1000) * speedFactor;

        /* 上下文丢失 → 立即完成（§4：释放不可逆） */
        if (rend.isContextLost()) {
          cancelAnimationFrame(raf);
          raf = 0;
          savePerfMetric();
          spec.onComplete();
          return;
        }

        /* 绘制一帧（renderer 内部：clear → draw#1 底图 → CPU 二分 → draw#2 粒子） */
        rend.draw(tRel);

        /* 终止条件：tRel > Tsweep + Lmax + 0.5（所有粒子死亡 + 余量） */
        if (tRel > endT) {
          cancelAnimationFrame(raf);
          raf = 0;
          savePerfMetric();
          spec.onComplete();
          return;
        }

        raf = requestAnimationFrame(loop);
      };

      raf = requestAnimationFrame(loop);

      return {
        /**
         * 加速收尾（§4 时钟重映射）：将时钟倍速设为 2.5。
         * 闭式位移天然支持——只需让 uT 跑得更快，GPU 端公式全部正确。
         */
        accelerate() {
          speedFactor = 2.5;
        },
        /** 释放当前消散（取消 rAF，渲染器不销毁——可复用 §4 / V2-9） */
        dispose() {
          if (raf) {
            cancelAnimationFrame(raf);
            raf = 0;
          }
          savePerfMetric();
        },
      };
    },

    /* ── pause/resume：暂停/恢复动画循环 ── */
    pause() {
      if (!paused) {
        paused = true;
        /* 记录暂停时的 t_rel 快照（resume 时重新定基消除暂停时长） */
        pausedTrel = ((performance.now() - t0) / 1000) * speedFactor;
      }
    },
    resume() {
      if (paused) {
        paused = false;
        /* 重新定基：让 performance.now() - newT0 = pausedTrel / speedFactor * 1000 */
        t0 = performance.now() - (pausedTrel / speedFactor) * 1000;
      }
    },

    /* ── destroy：彻底销毁引擎 ── */
    destroy() {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      renderer?.destroy();
      renderer = null;
    },
  };
}
