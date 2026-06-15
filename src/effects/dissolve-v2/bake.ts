/**
 * 消散特效 v2 —— CPU 烘焙器（纯函数，可单测）。
 *
 * 规格唯一口径：
 *   - 点火场公式：docs/plan/2026-06-13-dissolve-v2-design.md §1.4
 *   - VBO 布局 / 管线 / 分带聚合：同文档 §2
 *   - 参数表 / 编排约束：同文档 §3
 *   - 接口契约：docs/plan/2026-06-13-dissolve-v2-implementation-plan.md Task V2-2
 *
 * 职责：
 *   释放时把可视区每个墨水设备像素烘焙为一粒静态粒子（一次性 VBO 上传）。
 *   输入 = 光栅化位图 + 行几何 + 注入的噪声/随机源；
 *   输出 = 交错 VBO ArrayBuffer（按 t_a 升序基数排序）、
 *          t_a 量化位图（与粒子共享同一量化值——方案 B 的命门）、
 *          前缀计数表（CPU 二分 [begin,end) 用）。
 *
 * 设计约束（必须遵守）：
 *   - 纯函数、零副作用——全部随机性由调用方注入（确定性测试）。
 *   - 隐私：throw 的消息不得包含用户文本（位图内容只是像素数据，不含文字语义）。
 *   - 参数校验在烘焙入口一次性完成（validateParams + 编排约束①）。
 */

import { DEFAULT_PARAMS, validateParams, type V2Params } from "./formulas";
import { dNorm } from "@/effects/dissolve/timing";

/* ====================================================================== *
 * 常量
 * ====================================================================== */

/** VBO 每粒子字节数（§2 布局：aPos u16×2 + aColor u8×4 + aMeta u8×4 = 12B）。 */
export const BYTES_PER_PARTICLE = 12;

/* ====================================================================== *
 * 类型定义（§2 接口契约）
 * ====================================================================== */

/**
 * 烘焙输入——调用方（engine.ts）组装后传入，保证确定性。
 *
 * pixels：光栅化位图（设备像素 RGBA，alpha>0 = 墨水）。
 * lines：rasterize.ts 行几何（设备像素域），用于 d_macro 双向涟漪。
 * sweepStartY：触点 y 坐标（设备像素），双向涟漪起点。
 * Tsweep：扫掠时长（s），由 timing.ts deriveTiming 提供。
 * Lmax：粒子寿命上限（s）。
 * fontSizeDevPx：字号（设备像素），用于派生 λ_e 等参数。
 * cap：粒子上限（桌面 300k / 移动 100k），超限则 k=2 聚合。
 * viewportBand：烘焙带 y 范围（含 ‖Δ‖_max 缓冲），带外像素不产粒。
 * noise：注入的 3D simplex 噪声实例（createNoise3D(seed)）。
 * random：注入的 PRNG（mulberry32(seed)），用于 L 归一和 seed 字节。
 * params：可选参数覆盖（默认 DEFAULT_PARAMS）。
 */
export interface BakeInput {
  /** 设备像素位图（RGBA，alpha>0 全收为墨水像素）。 */
  pixels: { data: Uint8ClampedArray; width: number; height: number };
  /** rasterize.ts 行几何（设备像素域）。 */
  lines: { yTop: number; height: number }[];
  /** 触点 y 坐标（设备像素），双向涟漪起点（§1.4 d_macro）。 */
  sweepStartY: number;
  /** 扫掠时长（s）。 */
  Tsweep: number;
  /** 粒子寿命上限（s）。 */
  Lmax: number;
  /** 字号（设备像素）。 */
  fontSizeDevPx: number;
  /** 粒子上限——超限则 k=2 聚合（§2 分带）。 */
  cap: number;
  /** 烘焙带 y 范围（含 ‖Δ‖_max 缓冲），带外像素不产粒。 */
  viewportBand: { yMin: number; yMax: number };
  /** 注入的 3D simplex 噪声实例（确定性测试用）。 */
  noise: (x: number, y: number, z: number) => number;
  /** 注入的 PRNG（确定性测试用）。 */
  random: () => number;
  /** 可选参数覆盖（默认 DEFAULT_PARAMS）。 */
  params?: V2Params;
}

/**
 * 烘焙结果——engine.ts 用于 GL 上传和每帧 CPU 二分。
 *
 * vbo：交错 12B/粒 ArrayBuffer，按 t_a 升序基数排序（§2 布局）。
 * count：粒子总数。
 * taBitmap：与位图同尺寸的 t_a 量化场（255=永不点火/非墨水哨兵）。
 * prefix：256 桶前缀计数（prefix[b] = t_a ≤ b 的粒子数），CPU 二分用。
 * kUsed：实际采样档（1=全保真，2=2×2 聚合）。
 */
export interface BakeResult {
  /** 交错 VBO ArrayBuffer（12B/粒，按 t_a 升序基数排序）。 */
  vbo: ArrayBuffer;
  /** 粒子总数。 */
  count: number;
  /** 与位图同尺寸的 t_a 量化场（墨水 ∈ [0,254]，非墨水/带外 = 255 哨兵）。 */
  taBitmap: Uint8Array;
  /** 256 桶前缀计数表（prefix[b] = t_a ≤ b 的粒子数；prefix[255] = count）。 */
  prefix: Uint32Array;
  /** 实际采样档（1=像素级全保真，2=2×2 块聚合）。 */
  kUsed: 1 | 2;
}

/* ====================================================================== *
 * 辅助：ρ 密度场（§1.4 边缘侵蚀）
 * ====================================================================== */

/**
 * 3×3 邻域源 alpha 加权墨水密度 ρ(p₀)（设计文档 §1.4）。
 *
 * 计算以 (x,y) 为中心的 3×3 邻域（含自身）的 alpha 值之和，
 * 除以 9×255 归一化到 [0,1]。越界像素视为 alpha=0（空白）。
 *
 * 物理意义：ρ 低 → 边缘像素 → −κ_e·(1−ρ) 提前剥离 = 纸张烧焦从边缘侵蚀。
 * CPU 烘焙期断言：AA 边缘 ρ < 直边 ρ < 内部 ρ（规格 3）。
 *
 * @param bmp - 位图对象（data: Uint8ClampedArray, width, height）
 * @param cx - 中心 x 坐标（设备像素）
 * @param cy - 中心 y 坐标（设备像素）
 * @returns ρ ∈ [0, 1]
 */
export function inkDensity3x3(
  bmp: { data: Uint8ClampedArray; width: number; height: number },
  cx: number,
  cy: number,
): number {
  let sum = 0;
  /* 遍历 3×3 邻域（含自身），越界视为 alpha=0 */
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx;
      const ny = cy + dy;
      /* 越界像素 alpha=0（空白边界） */
      if (nx >= 0 && nx < bmp.width && ny >= 0 && ny < bmp.height) {
        /* alpha 通道在 RGBA 排列的第 4 字节（偏移 +3） */
        sum += bmp.data[(ny * bmp.width + nx) * 4 + 3];
      }
    }
  }
  /* 归一化：9 个邻域 × 最大 alpha 255 = 2295 */
  return sum / (9 * 255);
}

/* ====================================================================== *
 * 内部工具
 * ====================================================================== */

/** 数值夹取：v 限制到 [lo, hi]。 */
const clamp = (v: number, lo: number, hi: number): number =>
  Math.min(Math.max(v, lo), hi);

/**
 * 查找像素 (x, y) 所属行的 yNorm（双向涟漪距离归一化，§1.4）。
 *
 * yNorm = |行中心 y − sweepStartY| / span，
 * 其中 span = max(|lineTop − startY|, |lineBottom − startY|) 遍历所有行取最大。
 * 离触点越远的行 yNorm 越大 → d_macro 越大 → 越晚点燃。
 */
function computeYNorm(
  py: number,
  lines: { yTop: number; height: number }[],
  sweepStartY: number,
): number {
  /* 找到像素所属行 */
  let lineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (py >= lines[i].yTop && py < lines[i].yTop + lines[i].height) {
      lineIdx = i;
      break;
    }
  }
  /* 像素不在任何行内——降级为按绝对 y 归一（理论上不应出现） */
  const lineTop = lineIdx >= 0 ? lines[lineIdx].yTop : py;

  /* span = 所有行端点到 sweepStartY 的最大距离（归一化分母） */
  let span = 0;
  for (const line of lines) {
    span = Math.max(span, Math.abs(line.yTop - sweepStartY));
    span = Math.max(span, Math.abs(line.yTop + line.height - sweepStartY));
  }

  /* yNorm = |行顶 − 触点| / span；span=0 时退化为 0（单行触点恰在行顶） */
  if (span <= 0) return 0;
  return Math.abs(lineTop - sweepStartY) / span;
}

/* ====================================================================== *
 * 主函数：bake（§2 管线，纯函数）
 * ====================================================================== */

/**
 * CPU 烘焙主函数：位图 → {vbo, taBitmap, prefix, count, kUsed}。
 *
 * 管线步骤（§2）：
 *   1. 参数校验（validateParams + 编排约束①）
 *   2. 墨水像素提取（alpha>0 全收，分带裁剪）
 *   3. t_i 场计算（d_macro + κ_n·n₀ − κ_e·(1−ρ)，clamp [0,1]×Tsweep）
 *   4. u8 量化（t_a = round(clamp(t_i/Tsweep, 0, 1) × 254)，0..254；255=哨兵）
 *   5. 聚合判定（N_ink > cap → k=2，2×2 块聚合）
 *   6. 基数排序（256 桶 counting sort，O(n)）
 *   7. VBO 打包（12B/粒，小端交错布局）
 *
 * @throws 参数校验失败或编排约束①不满足时抛出（消息不含用户文本——隐私）。
 */
export function bake(input: BakeInput): BakeResult {
  const {
    pixels, lines, sweepStartY, Tsweep, Lmax,
    fontSizeDevPx, cap, viewportBand, noise, random,
  } = input;
  const params = input.params ?? DEFAULT_PARAMS;
  const { width, height, data } = pixels;

  /* ------------------------------------------------------------------ *
   * 步骤 1：参数校验（§3 约束表——消息不含用户文本，隐私安全）
   * ------------------------------------------------------------------ */

  /* 1a. validateParams：不依赖 Tsweep 的全部约束 */
  const issues = validateParams(params);
  if (issues.length > 0) {
    throw new Error(`参数校验失败：${issues.join("；")}`);
  }

  /* 1b. 编排约束①（§3）：(0.34·κ_n + 0.25·κ_e)·Tsweep ≥ 0.2s
   * 物理含义：可辨认期（从首像素点火到字形不可辨认）至少 0.2 秒，
   * 否则消散太快用户看不到烧焦过程。 */
  const readability = (0.34 * params.kappaN + 0.25 * params.kappaE) * Tsweep;
  if (readability < 0.2) {
    throw new Error(
      `编排约束①不满足：(0.34·κ_n + 0.25·κ_e)·Tsweep = ${readability.toFixed(4)} < 0.2s`,
    );
  }

  /* ------------------------------------------------------------------ *
   * 步骤 2–4：墨水提取 + t_i 场计算 + u8 量化
   * ------------------------------------------------------------------ */

  /* taBitmap：全位图的 t_a 量化场（255=非墨水/带外哨兵） */
  const totalPixels = width * height;
  const taBitmap = new Uint8Array(totalPixels);
  taBitmap.fill(255); // 初始全部标记为哨兵（非墨水）

  /* 侵蚀采样尺度 s_e = 1/λ_e（§1.4，§3） */
  const sE = 1 / params.lambdaE;

  /* d_macro 参数（§1.4 双向涟漪——沿用 v1 timing.ts dNorm）：
   * multiline = 行数 > 1；maxScore = 0.4 + (multiline ? 1.4 : 0) */
  const multiline = lines.length > 1;
  const maxScore = 0.4 + (multiline ? 1.4 : 0);

  /* 第一遍扫描：计算带内墨水像素的 t_a 并写入 taBitmap */
  let nInk = 0; // 带内墨水像素计数（决定聚合档位）
  for (let y = 0; y < height; y++) {
    /* 分带裁剪（§2）：带外像素不烘焙，taBitmap 保持哨兵 255 */
    if (y < viewportBand.yMin || y >= viewportBand.yMax) continue;

    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha === 0) continue; // 非墨水像素——跳过（taBitmap 已为 255）

      nInk++;

      /* --- d_macro：宏观扫掠（双向涟漪，timing.ts dNorm） --- */
      const xNorm = x / width;
      const yNorm = computeYNorm(y, lines, sweepStartY);
      const dMacro = dNorm(xNorm, yNorm, maxScore);

      /* --- n₀：颗粒侵蚀噪声（§1.4，相关长度 ~λ_e 的场噪声，非白噪声） --- */
      /* noise 返回 [-1,1]，映射到 [0,1] 取 (n₀+1)/2，再减 0.5 得 [-0.5,0.5] 偏移量，
       * 等价于直接取 noise * 0.5 作为偏移。
       * 但规格公式写的是 κ_n·(n₀ − 0.5)，其中 n₀ ∈ [0,1]，
       * 所以 n₀ = (noise(x·s_e, y·s_e, 0) + 1) / 2 */
      const n0 = (noise(x * sE, y * sE, 0) + 1) / 2;

      /* --- ρ：3×3 alpha 加权墨水密度（§1.4） --- */
      const rho = inkDensity3x3(pixels, x, y);

      /* --- t_i 点火时刻（§1.4 公式）：
       *   t_i = Tsweep · clamp(d_macro + κ_n·(n₀ − 0.5) − κ_e·(1 − ρ), 0, 1)
       * --- */
      const rawScore = dMacro + params.kappaN * (n0 - 0.5) - params.kappaE * (1 - rho);
      const tNorm = clamp(rawScore, 0, 1);

      /* --- u8 量化（§2）：t_a = round(tNorm × 254)，值域 [0, 254]，255 留哨兵 --- */
      const ta = Math.round(tNorm * 254);
      taBitmap[y * width + x] = ta;
    }
  }

  /* ------------------------------------------------------------------ *
   * 步骤 5：聚合判定（§2 分带聚合，N_ink > cap → k=2）
   * ------------------------------------------------------------------ */
  const kUsed: 1 | 2 = nInk > cap ? 2 : 1;

  /* ------------------------------------------------------------------ *
   * 步骤 6–7：根据 k 档位，收集粒子并基数排序 + VBO 打包
   * ------------------------------------------------------------------ */

  if (kUsed === 1) {
    /* ---- k=1 全保真档：每个带内墨水像素 → 一粒粒子 ---- */
    return bakeK1(pixels, width, height, taBitmap, nInk, random, viewportBand);
  } else {
    /* ---- k=2 聚合档：2×2 块聚合 ---- */
    return bakeK2(pixels, width, height, taBitmap, cap, random, viewportBand);
  }
}

/* ====================================================================== *
 * k=1 全保真档烘焙
 * ====================================================================== */

/**
 * k=1 全保真档：每个带内墨水像素 → 一粒 12B 粒子。
 *
 * VBO 布局（12B/粒，小端 DataView）：
 *   offset 0: aPos — u16×2（设备像素 x, y）
 *   offset 4: aColor — u8×4（预乘 R, G, B, 源 alpha）
 *   offset 8: aMeta — u8×4（t_a, L_norm, seed, k=1）
 */
function bakeK1(
  pixels: { data: Uint8ClampedArray; width: number; height: number },
  width: number,
  height: number,
  taBitmap: Uint8Array,
  nInk: number,
  random: () => number,
  viewportBand: { yMin: number; yMax: number },
): BakeResult {
  const { data } = pixels;

  /* 临时粒子数组（排序前）——每粒记录 (x, y, r, g, b, a, ta, lNorm, seed) */
  interface RawParticle {
    x: number; y: number;
    r: number; g: number; b: number; a: number;
    ta: number; lNorm: number; seed: number;
  }

  const particles: RawParticle[] = [];
  particles.length = nInk; // 预分配
  let idx = 0;

  for (let y = 0; y < height; y++) {
    if (y < viewportBand.yMin || y >= viewportBand.yMax) continue;
    for (let x = 0; x < width; x++) {
      const pixIdx = y * width + x;
      const alpha = data[pixIdx * 4 + 3];
      if (alpha === 0) continue;

      const ta = taBitmap[pixIdx];

      /* 预乘颜色存储（§2）：R_pm = round(R · alpha / 255) */
      const srcR = data[pixIdx * 4];
      const srcG = data[pixIdx * 4 + 1];
      const srcB = data[pixIdx * 4 + 2];
      const rPm = Math.round(srcR * alpha / 255);
      const gPm = Math.round(srcG * alpha / 255);
      const bPm = Math.round(srcB * alpha / 255);

      /* L 归一化 u8 和 seed u8（注入 random 保确定性） */
      const lNorm = Math.floor(random() * 256) & 0xFF;
      const seed = Math.floor(random() * 256) & 0xFF;

      particles[idx++] = {
        x, y,
        r: rPm, g: gPm, b: bPm, a: alpha,
        ta, lNorm, seed,
      };
    }
  }

  /* 基数排序（§2 管线，256 桶 counting sort，O(n)） */
  return radixSortAndPack(particles, nInk, taBitmap, 1);
}

/* ====================================================================== *
 * k=2 聚合档烘焙
 * ====================================================================== */

/**
 * k=2 聚合档：2×2 块聚合，颜色=预乘均值，α=覆盖率均值，
 * 位置=块左上角（着色器以 aPos+0.5·k 取块中心），t_a=块内最小。
 */
function bakeK2(
  pixels: { data: Uint8ClampedArray; width: number; height: number },
  width: number,
  height: number,
  taBitmap: Uint8Array,
  cap: number,
  random: () => number,
  viewportBand: { yMin: number; yMax: number },
): BakeResult {
  const { data } = pixels;

  interface RawParticle {
    x: number; y: number;
    r: number; g: number; b: number; a: number;
    ta: number; lNorm: number; seed: number;
  }

  const particles: RawParticle[] = [];

  /* 2×2 块遍历（块坐标以 2 为步长） */
  for (let by = 0; by < height; by += 2) {
    for (let bx = 0; bx < width; bx += 2) {
      /* 收集块内最多 4 个像素的颜色和 t_a */
      let sumR = 0, sumG = 0, sumB = 0, sumA = 0;
      let minTa = 255;
      let inkCount = 0;

      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const px = bx + dx;
          const py = by + dy;
          if (px >= width || py >= height) continue;

          /* 带外裁剪（§2） */
          if (py < viewportBand.yMin || py >= viewportBand.yMax) continue;

          const pixIdx = py * width + px;
          const alpha = data[pixIdx * 4 + 3];
          if (alpha === 0) continue;

          inkCount++;

          /* 预乘颜色累加（均值用） */
          const srcR = data[pixIdx * 4];
          const srcG = data[pixIdx * 4 + 1];
          const srcB = data[pixIdx * 4 + 2];
          sumR += Math.round(srcR * alpha / 255);
          sumG += Math.round(srcG * alpha / 255);
          sumB += Math.round(srcB * alpha / 255);
          sumA += alpha;

          /* 块最小 t_a（先燃者代表整块——§2 聚合规则） */
          minTa = Math.min(minTa, taBitmap[pixIdx]);
        }
      }

      /* 空块跳过 */
      if (inkCount === 0) continue;

      /* 颜色 = 预乘均值（÷4 含空白格——§2 大点精灵替代整块时光能守恒） */
      const r = Math.round(sumR / 4);
      const g = Math.round(sumG / 4);
      const b = Math.round(sumB / 4);
      const a = Math.round(sumA / 4);

      /* L 归一化 u8 和 seed u8 */
      const lNorm = Math.floor(random() * 256) & 0xFF;
      const seed = Math.floor(random() * 256) & 0xFF;

      particles.push({
        x: bx, y: by,
        r, g, b, a,
        ta: minTa,
        lNorm, seed,
      });
    }
  }

  return radixSortAndPack(particles, particles.length, taBitmap, 2);
}

/* ====================================================================== *
 * 基数排序 + VBO 打包（k=1/k=2 共用）
 * ====================================================================== */

/**
 * 256 桶 counting sort（基数排序，O(n)）+ 12B VBO 交错打包。
 *
 * 排序键 = t_a（u8，值域 [0,254]；255=哨兵——粒子永远不携带）。
 * 排序后 VBO 内 t_a 单调不减（§2 管线要求，engine 据此二分 [begin, end)）。
 *
 * prefix[b] = t_a ≤ b 的粒子数（累积前缀计数表），用于每帧 CPU 二分。
 */
function radixSortAndPack(
  particles: { x: number; y: number; r: number; g: number; b: number; a: number; ta: number; lNorm: number; seed: number }[],
  count: number,
  taBitmap: Uint8Array,
  k: 1 | 2,
): BakeResult {
  /* ---- 1. 桶计数（256 桶） ---- */
  const hist = new Uint32Array(256);
  for (let i = 0; i < count; i++) {
    hist[particles[i].ta]++;
  }

  /* ---- 2. 前缀和（prefix[b] = t_a ≤ b 的粒子数） ---- */
  const prefix = new Uint32Array(256);
  let acc = 0;
  for (let b = 0; b < 256; b++) {
    acc += hist[b];
    prefix[b] = acc;
  }

  /* ---- 3. 反向桶偏移（用于稳定排序的写入位置） ---- */
  /* offset[b] = t_a < b 的粒子数（= prefix[b-1]；b=0 时 = 0） */
  const offset = new Uint32Array(256);
  for (let b = 1; b < 256; b++) {
    offset[b] = prefix[b - 1];
  }

  /* ---- 4. 分配 VBO 并按 t_a 排序写入 ---- */
  const vbo = new ArrayBuffer(count * BYTES_PER_PARTICLE);
  const view = new DataView(vbo);

  for (let i = 0; i < count; i++) {
    const p = particles[i];
    const pos = offset[p.ta]++;
    const o = pos * BYTES_PER_PARTICLE;

    /* aPos: u16×2（设备像素 x, y，小端） */
    view.setUint16(o, p.x, true);
    view.setUint16(o + 2, p.y, true);

    /* aColor: u8×4（预乘 R, G, B, 源 alpha） */
    view.setUint8(o + 4, p.r);
    view.setUint8(o + 5, p.g);
    view.setUint8(o + 6, p.b);
    view.setUint8(o + 7, p.a);

    /* aMeta: u8×4（t_a 量化, L 归一化, seed, k 档标志） */
    view.setUint8(o + 8, p.ta);
    view.setUint8(o + 9, p.lNorm);
    view.setUint8(o + 10, p.seed);
    view.setUint8(o + 11, k);
  }

  return { vbo, count, taBitmap, prefix, kUsed: k };
}
