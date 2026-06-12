import { describe, it, expect } from "vitest";
import { sampleInkPixels } from "@/effects/dissolve/sampling";

/** 构造合成"像素数据"：w×h 全透明，中央 50×50 不透明方块（alpha=255）。 */
function makeSquare(w = 100, h = 100, boxX = 25, boxY = 25, boxSize = 50) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = boxY; y < boxY + boxSize; y++)
    for (let x = boxX; x < boxX + boxSize; x++) {
      const i = (y * w + x) * 4;
      data[i] = 200; data[i + 1] = 100; data[i + 2] = 50; data[i + 3] = 255;
    }
  return { data, width: w, height: h };
}

const seeded = () => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; };

describe("sampleInkPixels", () => {
  it("alpha 阈值：低于 96 的像素不发射粒子", () => {
    const img = makeSquare();
    // 把方块 alpha 改为 80（低于阈值）
    for (let i = 3; i < img.data.length; i += 4) if (img.data[i] === 255) img.data[i] = 80;
    const out = sampleInkPixels(img, { stride: 2, budget: 99999, random: seeded() });
    expect(out.count).toBe(0);
  });

  it("步长 k=2 时数量 ≈ 墨水面积/4（±10%），位置都在方块内（含 ±k/2 抖动）", () => {
    const img = makeSquare();
    const out = sampleInkPixels(img, { stride: 2, budget: 99999, random: seeded() });
    expect(out.count).toBeGreaterThan(50 * 50 / 4 * 0.9);
    expect(out.count).toBeLessThan(50 * 50 / 4 * 1.1);
    for (let i = 0; i < out.count; i++) {
      expect(out.x[i]).toBeGreaterThanOrEqual(24); expect(out.x[i]).toBeLessThan(76);
      expect(out.y[i]).toBeGreaterThanOrEqual(24); expect(out.y[i]).toBeLessThan(76);
    }
  });

  it("抽稀：预算 100 时产出 ≤100 且 ≥80（概率抽稀的合理波动范围）", () => {
    const img = makeSquare();
    const out = sampleInkPixels(img, { stride: 2, budget: 100, random: seeded() });
    expect(out.count).toBeLessThanOrEqual(100);
    expect(out.count).toBeGreaterThanOrEqual(80);
  });

  it("逐像素提取 RGB 作为基色（emoji 保色裁决 §14-10）", () => {
    const img = makeSquare();
    const out = sampleInkPixels(img, { stride: 4, budget: 99999, random: seeded() });
    expect(out.r[0]).toBe(200); expect(out.g[0]).toBe(100); expect(out.b[0]).toBe(50);
  });
});
