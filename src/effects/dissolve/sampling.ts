/**
 * 像素采样器 —— 把光栅化位图变成粒子种子（技术路线 §4.1 步骤[3]）。
 *
 * 关键参数（裁决口径，§6 参数表）：
 * - alpha 阈值 96：>128 会丢 CJK 细笔画的抗锯齿边缘，<64 会产生幽灵粒子
 * - 抽稀 = 均匀概率（budget/估算数）而非加大步长——抽稀让整段文字均匀变稀，
 *   加大 k 会让细笔画整段消失
 * - 位置加 ±k/2 抖动去网格感
 * - 逐像素读 RGB 作基色（彩色 emoji 保色，§14-10）
 *
 * 输入是 {data,width,height} 纯数据结构（而非 ImageData 类型）——
 * 让本模块在 node 环境可测，不依赖 canvas。
 *
 * 【cap vs budget 截断策略说明】
 * cap（数组容量）设为 budget + 余量，仅用于预分配 TypedArray 长度，
 * 防止 realloc。发射循环里对 count 增设 budget 硬上限
 * （`if (out.count >= opts.budget) return out`），确保产出 ≤ budget。
 * 这会让扫描尾部的极少数粒子（约 0-3 个）无机会发射，
 * 但 keepP = budget/inkCount 的期望值本身就是 budget，
 * 硬截断只裁掉二项分布右尾超出部分，空间均匀性损失可忽略。
 */

/** 像素源数据结构——纯数据，不依赖 DOM 的 ImageData 类型 */
export interface PixelSource { data: Uint8ClampedArray; width: number; height: number }

/** 采样结果：SoA 布局，与粒子池对齐 */
export interface SampleResult {
  count: number;
  x: Float32Array; y: Float32Array;          // 位图内坐标（px，含抖动）
  r: Uint8Array; g: Uint8Array; b: Uint8Array; // 基色
}

/** alpha 阈值：>96 才认为是"墨水像素"（§6 参数表裁决） */
const ALPHA_THRESHOLD = 96;

/**
 * 从像素源中采样墨水像素，生成粒子种子数据。
 *
 * @param img   - 像素源（data/width/height），通常来自 canvas getImageData
 * @param opts  - 采样选项
 *   - stride:  网格步长 k，每 k×k 区域采一个点
 *   - budget:  最大粒子数预算（硬上限）
 *   - random:  [0,1) 伪随机函数（外部注入，方便测试用固定种子）
 * @returns SampleResult，count 为实际采样数，各数组前 count 个元素有效
 */
export function sampleInkPixels(
  img: PixelSource,
  opts: { stride: number; budget: number; random: () => number },
): SampleResult {
  const { data, width, height } = img;
  const k = opts.stride;

  // 第一遍：数墨水像素（决定抽稀概率）。两遍扫描比先收集再丢弃省内存。
  let inkCount = 0;
  for (let y = 0; y < height; y += k)
    for (let x = 0; x < width; x += k)
      if (data[(y * width + x) * 4 + 3] > ALPHA_THRESHOLD) inkCount++;

  // keepP = 保留概率，当 inkCount ≤ budget 时 keepP=1（全保留）
  const keepP = Math.min(1, opts.budget / Math.max(inkCount, 1));

  // cap = 数组预分配容量（含余量，防止概率波动导致 realloc）
  const cap = Math.min(inkCount, opts.budget + Math.ceil(inkCount * 0.05) + 16);

  const out: SampleResult = {
    count: 0,
    x: new Float32Array(cap), y: new Float32Array(cap),
    r: new Uint8Array(cap), g: new Uint8Array(cap), b: new Uint8Array(cap),
  };

  // 第二遍：发射（均匀抽稀 + 抖动 + 取色）
  for (let y = 0; y < height; y += k) {
    for (let x = 0; x < width; x += k) {
      const i = (y * width + x) * 4;
      // alpha 阈值过滤：低于 96 的像素不发射粒子
      if (data[i + 3] <= ALPHA_THRESHOLD) continue;
      // 均匀概率抽稀：random() < keepP 才保留
      if (keepP < 1 && opts.random() >= keepP) continue;
      // 硬截断到 budget：确保产出 ≤ budget，裁掉二项分布右尾超出部分
      if (out.count >= opts.budget) return out;
      const n = out.count++;
      // 位置加 ±k/2 抖动去网格感
      out.x[n] = x + (opts.random() - 0.5) * k;
      out.y[n] = y + (opts.random() - 0.5) * k;
      // 逐像素读 RGB 作基色（彩色 emoji 保色，§14-10）
      out.r[n] = data[i]; out.g[n] = data[i + 1]; out.b[n] = data[i + 2];
    }
  }
  return out;
}
