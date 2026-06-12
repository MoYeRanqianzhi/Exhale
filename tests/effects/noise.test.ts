import { describe, it, expect } from "vitest";
import { createNoise3D } from "@/effects/engine/noise";

describe("createNoise3D（种子化 3D simplex）", () => {
  it("同种子 → 完全确定性（可复现是引擎调参与单测的前提）", () => {
    const a = createNoise3D(42), b = createNoise3D(42);
    for (let i = 0; i < 100; i++) {
      const x = i * 0.137, y = i * 0.291, z = i * 0.053;
      expect(a(x, y, z)).toBe(b(x, y, z));
    }
  });
  it("不同种子 → 场不同", () => {
    const a = createNoise3D(1), b = createNoise3D(2);
    let diff = 0;
    for (let i = 0; i < 50; i++) if (a(i * 0.1, 0, 0) !== b(i * 0.1, 0, 0)) diff++;
    expect(diff).toBeGreaterThan(40);
  });
  it("值域落在 [-1, 1] 且确实变化", () => {
    const n = createNoise3D(7);
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < 5000; i++) {
      const v = n(i * 0.0917, i * 0.0531, i * 0.013);
      min = Math.min(min, v); max = Math.max(max, v);
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(max - min).toBeGreaterThan(0.5); // 不是常数场
  });
});
