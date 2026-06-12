/**
 * 消散时长闭式模型 —— 技术路线 §4.3 / 裁决 §14-16 的唯一实现。
 *
 *   T_total = durationCap = clamp(4s + 字数×3ms, 4s, 10s)
 *   L_max   = clamp(0.45·T_total, 2.0s, 4.5s)
 *   T_sweep = T_total − 0.3s − L_max        ← 恒等式
 *   delay   = d_norm·T_sweep + rand·0.3s
 *   life    = (0.55 + 0.45·rand)·L_max
 *
 * 恒等式保证：max(delay) + max(life) = T_sweep + 0.3 + L_max = T_total，
 * 即最后一粒粒子消亡时刻永不超过 durationCap（本文件单测必须断言）。
 * 注意：消散时长【没有】CSS 令牌，此处即唯一事实源。
 */

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** 总时长（秒）：随文本长度增长，4s 起步、10s 封顶。 */
export function durationCap(chars: number): number {
  return clamp(4 + chars * 0.003, 4, 10);
}

/** 由总时长反解寿命上限与扫掠时长（恒等式收口三参数）。 */
export function deriveTiming(Ttotal: number): { Lmax: number; Tsweep: number } {
  const Lmax = clamp(0.45 * Ttotal, 2.0, 4.5);
  const Tsweep = Ttotal - 0.3 - Lmax;
  return { Lmax, Tsweep };
}

/**
 * 燃烧前沿评分归一化：d_norm = (0.4·x + 1.4·y) / maxScore ∈ [0,1]。
 * maxScore 是【实际内容】包围盒右下角的评分（调用方传入）——按内容归一化，
 * 单行文本（y 恒 0）也能得到满范围 [0,1] 的扫掠。y 权重大于 x：风按行扫过书页。
 */
export function dNorm(xNorm: number, yNorm: number, maxScore: number): number {
  if (maxScore <= 0) return 0; // 单字符等退化情况：无扫掠，立即激活
  return (0.4 * xNorm + 1.4 * yNorm) / maxScore;
}

/** 组合出每粒子的 delay 与 life（rand* 为 [0,1) 随机源，注入便于测试）。 */
export function makeDelayLife(
  dnorm: number, Tsweep: number, Lmax: number,
  randDelay: () => number, randLife: () => number,
): { delay: number; life: number } {
  return {
    delay: dnorm * Tsweep + randDelay() * 0.3,
    life: (0.55 + 0.45 * randLife()) * Lmax,
  };
}
