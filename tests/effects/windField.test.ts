import { describe, it, expect } from "vitest";
import { createNoise3D } from "@/effects/engine/noise";
import { evalCurl, buildCurlGrid, sampleCurl } from "@/effects/engine/windField";

const noise = createNoise3D(42);
const PARAMS = { baseFreq: 0.003, octaves: 3, eps: 2, time: 1.5, timeScale: 0.2 };

describe("curl 风场", () => {
  it("连续场散度 ≈ 0（curl 构造的数学正确性：div(∂ψ/∂y, -∂ψ/∂x) ≡ 0）", () => {
    // 用细步长 h 对 evalCurl 本身做数值散度，应接近 0（仅余差分误差）
    const h = 0.5;
    for (let i = 0; i < 20; i++) {
      const x = 100 + i * 37.3, y = 80 + i * 21.7;
      const vxp = evalCurl(noise, x + h, y, PARAMS), vxm = evalCurl(noise, x - h, y, PARAMS);
      const vyp = evalCurl(noise, x, y + h, PARAMS), vym = evalCurl(noise, x, y - h, PARAMS);
      const div = (vxp.vx - vxm.vx) / (2 * h) + (vyp.vy - vym.vy) / (2 * h);
      // 场量级 ~1，散度应小两个数量级以上
      expect(Math.abs(div)).toBeLessThan(0.02);
    }
  });

  it("双线性采样在网格点上 = 直接求值（插值正确性）", () => {
    const grid = buildCurlGrid(noise, { x0: 0, y0: 0, width: 480, height: 240, cellSize: 24, ...PARAMS });
    const out = { vx: 0, vy: 0 };
    // 取网格点 (3, 2) → 世界坐标 (72, 48)
    sampleCurl(grid, 72, 48, out);
    const direct = evalCurl(noise, 72, 48, PARAMS);
    expect(out.vx).toBeCloseTo(direct.vx, 5);
    expect(out.vy).toBeCloseTo(direct.vy, 5);
  });

  it("网格构建耗时与粒子数解耦（2400 点 ×3 八度 < 5ms，CI 宽松上限）", () => {
    const t0 = performance.now();
    buildCurlGrid(noise, { x0: 0, y0: 0, width: 1440, height: 960, cellSize: 24, ...PARAMS });
    expect(performance.now() - t0).toBeLessThan(5);
  });

  it("越界采样安全钳制（粒子飘出包围盒不崩溃）", () => {
    const grid = buildCurlGrid(noise, { x0: 0, y0: 0, width: 100, height: 100, cellSize: 24, ...PARAMS });
    const out = { vx: 0, vy: 0 };
    expect(() => sampleCurl(grid, -50, 9999, out)).not.toThrow();
    expect(Number.isFinite(out.vx)).toBe(true);
  });
});
