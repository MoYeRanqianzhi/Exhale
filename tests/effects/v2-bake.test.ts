/**
 * 消散特效 v2 CPU 烘焙器 —— 合成位图全测（TDD 先行测试）。
 *
 * 规格唯一口径：
 *   - 点火场 / 管线 / 参数：docs/plan/2026-06-13-dissolve-v2-design.md §1.4 / §2 / §3
 *   - 接口契约与 8 项测试规格：docs/plan/2026-06-13-dissolve-v2-implementation-plan.md Task V2-2
 *
 * 确定性原则：全部输入注入——createNoise3D(固定种子) 提供 n₀ 场噪声、
 * mulberry32(固定种子) 提供 random、位图由程序化构造器合成。
 * 任何机器、任何时刻运行，结果逐字节一致；断言全部来自规格推导，
 * 不是从实现反推的回归快照——实现错了测试必须挂。
 */
import { describe, it, expect } from "vitest";
import { createNoise3D } from "@/effects/engine/noise";
import { DEFAULT_PARAMS } from "@/effects/dissolve-v2/formulas";
import {
  bake,
  inkDensity3x3,
  BYTES_PER_PARTICLE,
  type BakeInput,
  type BakeResult,
} from "@/effects/dissolve-v2/bake";

/* ====================================================================== *
 * 测试工具：seeded PRNG / 合成位图构造器 / BakeInput 构造器 / VBO 解码器
 * ====================================================================== */

/**
 * mulberry32 —— 极小的种子化 PRNG（与 noise.ts 内部同算法的本地副本）。
 * 测试专用：保证 random 注入完全确定，bake 的 L 归一/seed 字节可复现。
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 位图纯数据结构（与 BakeInput.pixels 同形，node 可测、无 canvas 依赖）。 */
interface Bitmap {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** 全透明空位图构造器（RGBA 全 0 = 无墨水）。 */
function makeBitmap(width: number, height: number): Bitmap {
  return { data: new Uint8ClampedArray(width * height * 4), width, height };
}

/** 写单像素 RGBA（合成位图的最小笔刷）。 */
function setPx(bmp: Bitmap, x: number, y: number, r: number, g: number, b: number, a: number): void {
  const i = (y * bmp.width + x) * 4;
  bmp.data[i] = r;
  bmp.data[i + 1] = g;
  bmp.data[i + 2] = b;
  bmp.data[i + 3] = a;
}

/** 实心矩形填充：[x0, x0+w) × [y0, y0+h)。 */
function fillRect(
  bmp: Bitmap, x0: number, y0: number, w: number, h: number,
  r: number, g: number, b: number, a: number,
): void {
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++) setPx(bmp, x, y, r, g, b, a);
}

/**
 * 杂色测试位图（80×40）：确定性图样铺开 t_a 值域并混入半透明像素。
 * (13x+7y) mod 5 在每行恰好均匀命中各残差 → 墨水占 2/5、空白 3/5，
 * 既有不透明（255）又有半透明（128）墨水，覆盖"alpha>0 全收"路径。
 */
function variedBitmap(): Bitmap {
  const bmp = makeBitmap(80, 40);
  for (let y = 0; y < 40; y++)
    for (let x = 0; x < 80; x++) {
      const h = (x * 13 + y * 7) % 5;
      if (h === 0) setPx(bmp, x, y, 200, 120, 60, 255);
      else if (h === 2) setPx(bmp, x, y, 40, 80, 160, 128);
    }
  return bmp;
}

/**
 * "实心方块带 AA 边缘"位图（20×20，测试规格 3/7 指定构造）：
 * 1px 半透明环（alpha=96，模拟字体抗锯齿）包裹实心核（alpha=255）。
 *   - AA 环：x,y ∈ [3,16] 的边界一圈（52 像素）
 *   - 实心核：x,y ∈ [4,15]（其中 [5,14]² 是 3×3 全墨水的"深内部"）
 */
function aaSquare(): Bitmap {
  const bmp = makeBitmap(20, 20);
  fillRect(bmp, 3, 3, 14, 14, 10, 10, 10, 96); // 先画 AA 环区域
  fillRect(bmp, 4, 4, 12, 12, 10, 10, 10, 255); // 实心核覆盖中间
  return bmp;
}

/** 双行行几何（variedBitmap 的两行各 20px 高），用于多行扫掠路径。 */
const twoLines = () => [
  { yTop: 0, height: 20 },
  { yTop: 20, height: 20 },
];

/**
 * BakeInput 构造器：合理缺省 + 局部覆盖。
 * 缺省 Tsweep=3s 满足编排约束①（(0.34·0.2+0.25·0.25)·3 = 0.39 ≥ 0.2）；
 * 缺省带覆盖全位图、cap 取 1e6（不触发聚合）、单行行几何。
 */
function makeInput(pixels: Bitmap, overrides: Partial<BakeInput> = {}): BakeInput {
  return {
    pixels,
    lines: [{ yTop: 0, height: pixels.height }],
    sweepStartY: 0,
    Tsweep: 3,
    Lmax: 2,
    fontSizeDevPx: 32,
    cap: 1_000_000,
    viewportBand: { yMin: 0, yMax: pixels.height },
    noise: createNoise3D(42),
    random: mulberry32(7),
    ...overrides,
  };
}

/** VBO 单粒记录的解码形态（与 bake.ts 布局文档逐字段对应）。 */
interface DecodedParticle {
  x: number; y: number; // aPos u16×2：设备像素索引（k=2 时为块左上角）
  r: number; g: number; b: number; a: number; // aColor u8×4：预乘 RGB + 源 α₀
  ta: number; lNorm: number; seed: number; k: number; // aMeta u8×4
}

/** 按 §2 布局（12B/粒，小端）解码整个 VBO——测试侧的独立读取实现。 */
function readParticles(res: BakeResult): DecodedParticle[] {
  const view = new DataView(res.vbo);
  const out: DecodedParticle[] = [];
  for (let i = 0; i < res.count; i++) {
    const o = i * BYTES_PER_PARTICLE;
    out.push({
      x: view.getUint16(o, true),
      y: view.getUint16(o + 2, true),
      r: view.getUint8(o + 4),
      g: view.getUint8(o + 5),
      b: view.getUint8(o + 6),
      a: view.getUint8(o + 7),
      ta: view.getUint8(o + 8),
      lNorm: view.getUint8(o + 9),
      seed: view.getUint8(o + 10),
      k: view.getUint8(o + 11),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 规格 1：量化互补性（方案 B 的命门，§2）                                */
/* ------------------------------------------------------------------ */
describe("规格 1：t_a 量化互补性——粒子与 taBitmap 共享同一量化值", () => {
  it("k=1：每粒子 VBO 中 t_a === taBitmap[其像素索引]（严格相等）", () => {
    const bmp = variedBitmap();
    const res = bake(makeInput(bmp, { lines: twoLines() }));
    expect(res.kUsed).toBe(1); // cap=1e6 远大于墨水数 → 全保真档

    // 墨水像素数（alpha>0 全收，§2）必须 1:1 变成粒子
    let nInk = 0;
    for (let i = 3; i < bmp.data.length; i += 4) if (bmp.data[i] > 0) nInk++;
    expect(res.count).toBe(nInk);
    expect(res.vbo.byteLength).toBe(res.count * BYTES_PER_PARTICLE);

    // 命门断言：底图擦除（taBitmap）与粒子激活（VBO t_a）用同一个量化字节，
    // 任何一粒不相等都意味着"底图已擦但粒子未亮"（或反之）的构造性缝隙。
    for (const pt of readParticles(res)) {
      expect(pt.ta).toBe(res.taBitmap[pt.y * bmp.width + pt.x]);
      expect(pt.ta).toBeLessThanOrEqual(254); // 255 是哨兵，粒子永远不携带
      expect(pt.k).toBe(1);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 规格 2：基数排序正确性 + prefix 前缀表（§2 管线，O(n) 排序）            */
/* ------------------------------------------------------------------ */
describe("规格 2：VBO 按 t_a 升序 + prefix 桶前缀计数", () => {
  it("VBO 内 t_a 单调不减；prefix[b] = t_a≤b 的粒子数；prefix[255] = count", () => {
    const res = bake(makeInput(variedBitmap(), { lines: twoLines() }));
    const parts = readParticles(res);
    expect(parts.length).toBeGreaterThan(100); // 前提：样本量足够（非空跑）

    // 单调性：engine 据此用 [0, prefix[bucket]) 直接圈出已激活粒子区间
    for (let i = 1; i < parts.length; i++) {
      expect(parts[i].ta).toBeGreaterThanOrEqual(parts[i - 1].ta);
    }

    // prefix 与独立重数的桶计数逐桶一致（含哨兵桶 255 恒空）
    expect(res.prefix.length).toBe(256);
    const hist = new Uint32Array(256);
    for (const pt of parts) hist[pt.ta]++;
    expect(hist[255]).toBe(0); // 粒子永远不落入哨兵桶
    let acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      expect(res.prefix[b]).toBe(acc);
    }
    expect(res.prefix[255]).toBe(res.count);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 3：ρ 单调性 + κ_e 边缘提前剥离（§1.4 烘焙期断言）                  */
/* ------------------------------------------------------------------ */
describe("规格 3：ρ 密度场——烧焦从边缘开始", () => {
  it("AA 边缘 ρ < 直边 ρ < 内部 ρ（3×3 源 alpha 加权，独立采样点验证）", () => {
    const bmp = aaSquare();
    // (10,3)：AA 环顶边中点——上邻全空、自行 96、下行 255
    const rhoAA = inkDensity3x3(bmp, 10, 3);
    // (10,4)：实心核最上行（"直边"）——上行 96、自行与下行 255
    const rhoEdge = inkDensity3x3(bmp, 10, 4);
    // (10,10)：深内部——3×3 全 255
    const rhoIn = inkDensity3x3(bmp, 10, 10);
    expect(rhoAA).toBeLessThan(rhoEdge);
    expect(rhoEdge).toBeLessThan(rhoIn);
    expect(rhoIn).toBe(1); // 全墨水邻域密度恰为 1（÷9 含自身的归一化校验）
  });

  it("κ_e 生效：AA 边缘像素 t_i 均值 < 深内部像素 t_i 均值", () => {
    const bmp = aaSquare();
    const res = bake(makeInput(bmp));
    const q = res.taBitmap;
    let sumEdge = 0, nEdge = 0, sumIn = 0, nIn = 0;
    for (let y = 0; y < 20; y++)
      for (let x = 0; x < 20; x++) {
        const a = bmp.data[(y * 20 + x) * 4 + 3];
        if (a === 96) {
          sumEdge += q[y * 20 + x]; // AA 环（52 像素）
          nEdge++;
        } else if (a === 255 && x >= 5 && x <= 14 && y >= 5 && y <= 14) {
          sumIn += q[y * 20 + x]; // 深内部 [5,14]²（100 像素，ρ=1）
          nIn++;
        }
      }
    expect(nEdge).toBe(52); // 构造自检：环像素数 14²−12²
    expect(nIn).toBe(100);
    // 两个集合的 x 分布对称（均值 x_norm 相同），噪声均值 ≈ 0，
    // 唯一系统性差异是 −κ_e·(1−ρ) 项 → 边缘必须先燃
    expect(sumEdge / nEdge).toBeLessThan(sumIn / nIn);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 4：恒等式与量化域（§1.5）                                        */
/* ------------------------------------------------------------------ */
describe("规格 4：t_a 量化域与时长恒等式", () => {
  it("粒子 t_a ∈ [0,254]；解码 t_i ∈ [0,Tsweep]；max(t_a)/255·Tsweep+Lmax ≤ Tsweep+Lmax", () => {
    const Tsweep = 3, Lmax = 2; // 与 makeInput 缺省一致
    const bmp = variedBitmap();
    const res = bake(makeInput(bmp, { lines: twoLines(), Tsweep, Lmax }));

    let maxTa = 0;
    for (const pt of readParticles(res)) {
      expect(pt.ta).toBeGreaterThanOrEqual(0);
      expect(pt.ta).toBeLessThanOrEqual(254); // clamp 后量化域上限（255 留哨兵）
      maxTa = Math.max(maxTa, pt.ta);
      const ti = (pt.ta / 254) * Tsweep; // 解码约定：t_i = q/254·T_sweep
      expect(ti).toBeGreaterThanOrEqual(0);
      expect(ti).toBeLessThanOrEqual(Tsweep); // clamp 后 t_i ∈ [0, T_sweep]
    }
    // 计划字面恒等式（自明式，结构守护）：最后点火 + 最长寿命不破 §1.5 收口
    expect((maxTa / 255) * Tsweep + Lmax).toBeLessThanOrEqual(Tsweep + Lmax);

    // taBitmap 域划分：墨水 ∈ [0,254]，非墨水恒为哨兵 255
    for (let i = 0; i < bmp.width * bmp.height; i++) {
      if (bmp.data[i * 4 + 3] > 0) expect(res.taBitmap[i]).toBeLessThanOrEqual(254);
      else expect(res.taBitmap[i]).toBe(255);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 规格 5：颗粒噪声场化——n₀ 是相关长度 ≥λ_e 的场噪声，非逐像素白噪声（§1.4） */
/* ------------------------------------------------------------------ */
describe("规格 5：n₀ 场噪声相关性（非白噪声断言，A6 雪花判据前置）", () => {
  it("实心字块内相邻像素 t_i 差 < 0.3·κ_n·Tsweep 的比例 ≥ 80%", () => {
    // 64×32 全实心"字块"：相邻像素的 d_macro 差 ~1/64、内部 ρ 差为 0，
    // t_i 差由 κ_n·(Δn₀/2) 主导——若 n₀ 是白噪声，Δn₀ 量级 ~1，比例必挂；
    // 场噪声（λ_e=9.6px 相关长度）下相邻采样点只差 1/λ_e≈0.1 噪声单位。
    const bmp = makeBitmap(64, 32);
    fillRect(bmp, 0, 0, 64, 32, 20, 20, 20, 255);
    const res = bake(makeInput(bmp));
    const q = res.taBitmap;
    const W = 64, H = 32;

    // 阈值换算到量化域：|Δt_i| < 0.3·κ_n·Tsweep ⟺ |Δq| < 0.3·κ_n·254（Tsweep 约掉）
    const thr = 0.3 * DEFAULT_PARAMS.kappaN * 254; // = 15.24
    let pass = 0, total = 0;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        if (x + 1 < W) {
          total++;
          if (Math.abs(q[y * W + x] - q[y * W + x + 1]) < thr) pass++;
        }
        if (y + 1 < H) {
          total++;
          if (Math.abs(q[y * W + x] - q[(y + 1) * W + x]) < thr) pass++;
        }
      }
    expect(pass / total).toBeGreaterThanOrEqual(0.8);

    // 自检前提：噪声确实在起作用（t_a 不是常数场——否则上面比例空真）
    expect(new Set(Array.from(q)).size).toBeGreaterThan(10);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 6：分带烘焙与 2×2 聚合（§2 长文本分带）                            */
/* ------------------------------------------------------------------ */
describe("规格 6：viewportBand 分带 + cap 触发 k=2 聚合", () => {
  /** 带内 8 行 + 带外 6 行实心墨水的 16×16 位图（带 = [0,8)）。 */
  function bandedBitmap(): Bitmap {
    const bmp = makeBitmap(16, 16);
    fillRect(bmp, 0, 0, 16, 8, 200, 80, 40, 255); // 带内：rows 0..7
    fillRect(bmp, 0, 10, 16, 6, 200, 80, 40, 255); // 带外：rows 10..15
    return bmp;
  }
  const band = { yMin: 0, yMax: 8 };

  it("cap 缩小 → kUsed=2 且 count ≤ cap；聚合粒子携带块最小 t_a 与正确档位", () => {
    // 带内墨水 16×8=128 > cap=40 → 升 k=2 → 8×4=32 块 ≤ 40
    const res = bake(makeInput(bandedBitmap(), { viewportBand: band, cap: 40 }));
    expect(res.kUsed).toBe(2);
    expect(res.count).toBe(32);
    expect(res.count).toBeLessThanOrEqual(40);

    for (const pt of readParticles(res)) {
      // 位置 = 块左上角像素索引（着色器以 aPos+0.5·k 取块中心），必为偶数
      expect(pt.x % 2).toBe(0);
      expect(pt.y % 2).toBe(0);
      expect(pt.y).toBeLessThan(8); // 带外永不产粒
      expect(pt.k).toBe(2);
      // 纯色不透明块的预乘均值 = 原色、覆盖率均值 = 255（聚合不偏色）
      expect(pt.r).toBe(200);
      expect(pt.g).toBe(80);
      expect(pt.b).toBe(40);
      expect(pt.a).toBe(255);
      // t_a = 块内最小 t_a（先燃者代表整块，与底图擦除时序不脱节）
      let minQ = 255;
      for (const [cx, cy] of [[pt.x, pt.y], [pt.x + 1, pt.y], [pt.x, pt.y + 1], [pt.x + 1, pt.y + 1]]) {
        minQ = Math.min(minQ, res.taBitmap[cy * 16 + cx]);
      }
      expect(pt.ta).toBe(minQ);
    }
  });

  it("半覆盖块：颜色 = 预乘均值（÷4 含空白格）、α = 覆盖率均值", () => {
    // 4×4 位图仅 (0,0)/(1,0) 两粒墨水 → 块 (0,0) 覆盖率 2/4
    const bmp = makeBitmap(4, 4);
    setPx(bmp, 0, 0, 200, 80, 40, 255);
    setPx(bmp, 1, 0, 200, 80, 40, 255);
    const res = bake(makeInput(bmp, { cap: 1 })); // 2 > 1 → k=2
    expect(res.kUsed).toBe(2);
    expect(res.count).toBe(1);
    const [pt] = readParticles(res);
    // 预乘均值 = (200·2)/4 = 100 …——大点精灵替代整块时光能守恒的离散化
    expect(pt.r).toBe(100);
    expect(pt.g).toBe(40);
    expect(pt.b).toBe(20);
    expect(pt.a).toBe(128); // round(510/4) = round(127.5) = 128
    expect(pt.ta).toBe(Math.min(res.taBitmap[0], res.taBitmap[1]));
  });

  it("带外像素：不产出粒子且 taBitmap 保持哨兵 255（k=1 与 k=2 两档一致）", () => {
    const bmp = bandedBitmap();
    for (const cap of [40, 1_000_000]) {
      const res = bake(makeInput(bmp, { viewportBand: band, cap }));
      // 带外墨水行（10..15）：taBitmap 恒 255（不烘焙 = 底图永不擦除该区）
      for (let y = 10; y < 16; y++)
        for (let x = 0; x < 16; x++) expect(res.taBitmap[y * 16 + x]).toBe(255);
      // 所有粒子都在带内
      for (const pt of readParticles(res)) expect(pt.y).toBeLessThan(8);
    }
    // k=1 档（cap 充裕）下带内 128 粒全保真
    const full = bake(makeInput(bmp, { viewportBand: band }));
    expect(full.kUsed).toBe(1);
    expect(full.count).toBe(128);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 7：源 alpha 保留（抗锯齿进粒子，§2 墨水提取）                       */
/* ------------------------------------------------------------------ */
describe("规格 7：AA 边缘的源 alpha 原样进粒子", () => {
  it("AA 环粒子 α₀ === 96（源值）且 RGB 为预乘存储 round(c·α/255)", () => {
    const bmp = aaSquare();
    const res = bake(makeInput(bmp));
    expect(res.kUsed).toBe(1);
    const byPos = new Map<string, DecodedParticle>();
    for (const pt of readParticles(res)) byPos.set(`${pt.x},${pt.y}`, pt);

    // AA 环四个方位采样点：α₀ 必须逐字节等于源 alpha（保抗锯齿）
    for (const [x, y] of [[10, 3], [3, 10], [16, 10], [10, 16]]) {
      const pt = byPos.get(`${x},${y}`);
      expect(pt).toBeDefined();
      expect(pt!.a).toBe(96);
      // 预乘 RGB：round(10·96/255) = 4（§2 预乘存储约定）
      expect(pt!.r).toBe(Math.round((10 * 96) / 255));
      expect(pt!.g).toBe(Math.round((10 * 96) / 255));
      expect(pt!.b).toBe(Math.round((10 * 96) / 255));
    }
    // 不透明核对照：α=255 时预乘 RGB = 原色
    const core = byPos.get("10,10");
    expect(core).toBeDefined();
    expect(core!.a).toBe(255);
    expect(core!.r).toBe(10);
  });
});

/* ------------------------------------------------------------------ */
/* 规格 8：编排约束① + 参数校验进 bake 入口（§3 编排约束）                  */
/* ------------------------------------------------------------------ */
describe("规格 8：bake 入口校验——违例即 throw（消息不含用户文本）", () => {
  /** 最小合法墨水位图（校验路径在烘焙之前，内容无所谓）。 */
  function tinyInk(): Bitmap {
    const bmp = makeBitmap(8, 8);
    fillRect(bmp, 0, 0, 8, 8, 10, 10, 10, 255);
    return bmp;
  }

  it("编排约束①：(0.34κ_n+0.25κ_e)·Tsweep < 0.2s → throw", () => {
    // 标准档 κ：0.34·0.20 + 0.25·0.25 = 0.1305
    //   Tsweep = 1.0 → 0.1305 < 0.2 违例（可辨认期不足）
    //   Tsweep = 3.0 → 0.3915 ≥ 0.2 合法
    expect(() => bake(makeInput(tinyInk(), { Tsweep: 1.0 }))).toThrow(/编排约束/);
    expect(() => bake(makeInput(tinyInk(), { Tsweep: 3.0 }))).not.toThrow();
  });

  it("validateParams 违例（V_w,y=0 破坏先升后落）→ bake 入口即 throw", () => {
    expect(() =>
      bake(makeInput(tinyInk(), { params: { ...DEFAULT_PARAMS, windY: 0 } })),
    ).toThrow(/参数校验/);
  });
});

/* ------------------------------------------------------------------ */
/* 附加：d_macro 双向涟漪语义（§1.4 沿用 v1 §14 裁决——本任务实现说明）       */
/* ------------------------------------------------------------------ */
describe("附加：d_macro 双向涟漪——离 sweepStartY 越远的行越晚点燃", () => {
  it("三行文本、触点在中行附近：中行 < 下行 < 上行 的 t_a 均值次序", () => {
    // 行几何：yTop 0 / 8 / 16，各 4px 高；触点 y=10 →
    // |Δ| = 10 / 2 / 6 → y_norm = 1.0 / 0.2 / 0.6（span=10 归一）
    const bmp = makeBitmap(32, 20);
    fillRect(bmp, 0, 0, 32, 4, 10, 10, 10, 255); // line0：rows 0..3
    fillRect(bmp, 0, 8, 32, 4, 10, 10, 10, 255); // line1：rows 8..11
    fillRect(bmp, 0, 16, 32, 4, 10, 10, 10, 255); // line2：rows 16..19
    const res = bake(
      makeInput(bmp, {
        lines: [
          { yTop: 0, height: 4 },
          { yTop: 8, height: 4 },
          { yTop: 16, height: 4 },
        ],
        sweepStartY: 10,
      }),
    );
    /** 行区域 t_a 均值（行内 x 分布相同，差异只来自 1.4·y_norm 项）。 */
    const lineMean = (y0: number): number => {
      let sum = 0, n = 0;
      for (let y = y0; y < y0 + 4; y++)
        for (let x = 0; x < 32; x++) {
          sum += res.taBitmap[y * 32 + x];
          n++;
        }
      return sum / n;
    };
    const m0 = lineMean(0), m1 = lineMean(8), m2 = lineMean(16);
    expect(m1).toBeLessThan(m2); // 触点行先燃
    expect(m2).toBeLessThan(m0); // 双向扩散：距离序 = 点火序
  });
});
