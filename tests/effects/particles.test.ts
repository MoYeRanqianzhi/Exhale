import { describe, it, expect } from "vitest";
import { ParticlePool, type StepParams } from "@/effects/engine/particles";

/** 无风测试参数：只验证积分器本身（风场为 0 场）。 */
const CALM: StepParams = {
  windX: 0, windY: 0, curlStrength: 0,
  sampleWind: (_x, _y, out) => { out.vx = 0; out.vy = 0; },
  buoyancy: 0, buoyancyDecay: 1, gravity: 0, drag: 2,
};

function makePending(n: number, delayStep = 0.1, life = 1) {
  // 生成 n 个待激活粒子：位置原点、零初速、delay 递增
  return Array.from({ length: n }, (_, i) => ({
    x: 0, y: 0, delay: i * delayStep, life, size: 4, r: 43, g: 38, b: 64,
  }));
}

describe("ParticlePool", () => {
  it("指数阻力：无外力时速度按 e^(-c·dt) 衰减（积分器正确性）", () => {
    const pool = new ParticlePool(4);
    pool.enqueue([{ x: 0, y: 0, delay: 0, life: 100, size: 4, r: 0, g: 0, b: 0 }]);
    pool.step(0.001, CALM);                 // 激活
    pool.setVelocityForTest(0, 100, 0);     // 注入初速 vx=100
    pool.step(0.5, { ...CALM, drag: 2 });   // 0.5s 后
    // v = 100·e^(-2·0.5) = 100·e^-1 ≈ 36.79
    expect(pool.velX[0]).toBeCloseTo(100 * Math.exp(-1), 1);
  });

  it("dt 钳制 ≤33ms：切后台回来传入巨大 dt 不会让粒子瞬移", () => {
    const pool = new ParticlePool(4);
    pool.enqueue([{ x: 0, y: 0, delay: 0, life: 100, size: 4, r: 0, g: 0, b: 0 }]);
    pool.step(0.001, CALM);
    pool.setVelocityForTest(0, 100, 0);
    pool.step(5.0, CALM); // 传入 5 秒 —— 应按 0.033s 处理
    expect(pool.posX[0]).toBeLessThan(100 * 0.034);
  });

  it("槽位复用：预算 10、粒子 30，全部都活过且并发 ≤10", () => {
    const pool = new ParticlePool(10);
    pool.enqueue(makePending(30, 0.05, 0.2)); // 寿命短于错峰间隔总长，槽位会轮转
    let activatedTotal = 0, maxConcurrent = 0;
    for (let t = 0; t < 400; t++) {
      const r = pool.step(0.016, CALM);
      activatedTotal = r.activatedTotal;
      maxConcurrent = Math.max(maxConcurrent, r.alive);
    }
    expect(activatedTotal).toBe(30);   // 30 个全部激活过（无丢失）
    expect(maxConcurrent).toBeLessThanOrEqual(10);
    expect(pool.step(0.016, CALM).alive).toBe(0); // 最终全部死亡
  });

  it("浮力随年龄衰减 + 重力：粒子先升后落（灰烬叙事）", () => {
    const pool = new ParticlePool(2);
    pool.enqueue([{ x: 0, y: 0, delay: 0, life: 10, size: 4, r: 0, g: 0, b: 0 }]);
    const p: StepParams = { ...CALM, buoyancy: 80, buoyancyDecay: 1.0, gravity: 14, drag: 1.5 };
    let minY = 0;
    let yAt3s = 0;
    for (let t = 0; t < 188; t++) { pool.step(0.016, p); minY = Math.min(minY, pool.posY[0]); }
    yAt3s = pool.posY[0];
    expect(minY).toBeLessThan(0);      // 上升过（y 向下为正，负 = 向上）
    expect(yAt3s).toBeGreaterThan(minY); // 后期回落
  });
});
