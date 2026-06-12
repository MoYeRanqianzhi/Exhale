import { describe, it, expect } from "vitest";
import { durationCap, deriveTiming, dNorm, makeDelayLife } from "@/effects/dissolve/timing";

describe("时长闭式模型（技术路线 §4.3 / §14-16）", () => {
  it("durationCap：50字≈4.15s、2000字钳到10s、下限4s", () => {
    expect(durationCap(0)).toBe(4);
    expect(durationCap(50)).toBeCloseTo(4.15, 5);
    expect(durationCap(2000)).toBe(10);
    expect(durationCap(99999)).toBe(10);
  });

  it("恒等式：任意 T_total ∈ [4,10]，T_sweep + 0.3 + L_max = T_total", () => {
    for (const t of [4, 5.5, 7, 8.8, 10]) {
      const { Lmax, Tsweep } = deriveTiming(t);
      expect(Tsweep + 0.3 + Lmax).toBeCloseTo(t, 6);
      expect(Lmax).toBeGreaterThanOrEqual(2.0);
      expect(Lmax).toBeLessThanOrEqual(4.5);
      expect(Tsweep).toBeGreaterThan(0);
    }
  });

  it("【单测必须断言】最后一粒粒子消亡时刻 ≤ durationCap（全参数空间抽查）", () => {
    // 用确定性伪随机抽查 1000 组：delay + life ≤ T_total 恒成立
    let s = 1;
    const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (const chars of [1, 50, 300, 2000]) {
      const T = durationCap(chars);
      const { Lmax, Tsweep } = deriveTiming(T);
      for (let i = 0; i < 1000; i++) {
        const { delay, life } = makeDelayLife(rand(), Tsweep, Lmax, rand, rand);
        expect(delay + life).toBeLessThanOrEqual(T + 1e-9);
      }
    }
  });

  it("d_norm 按实际内容归一化到 [0,1]（单行文本 y 恒 0 也正确）", () => {
    // 内容包围盒：单行（maxScore 仅由 x 贡献）
    expect(dNorm(0, 0, 0.4)).toBe(0);
    expect(dNorm(1, 0, 0.4)).toBeCloseTo(1, 6);   // 行尾 = 1
    // 多行：maxScore = 0.4·1 + 1.4·1 = 1.8
    expect(dNorm(1, 1, 1.8)).toBeCloseTo(1, 6);
    expect(dNorm(0.5, 0.5, 1.8)).toBeCloseTo(0.5, 6);
  });
});
